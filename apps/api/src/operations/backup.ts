import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { AppContext } from '../context.js';
import { fail } from '../http.js';
import { checkDisk } from '../storage.js';
import { blobFile, digestFile, errorCode, isRecord, iso, storageKey, syncDirectory, syncFile } from './shared.js';

interface BackupBlob { sha256: string; size: number; storageKey: string }
export interface BackupManifest {
  formatVersion: 1; id: string; createdAt: string; snapshotAt: string;
  database: { file: 'metadata.sqlite'; size: number; sha256: string };
  schema: { version: string; sha256: string }[];
  blobs: BackupBlob[];
  config: { adminOrigin: string; downloadOrigin: string; trashRetentionDays: number; transferBudgetTimezone: string };
}
export interface BackupVerification { id: string; path: string; blobs: number; bytes: number; snapshotAt: string; verifiedAt: string }

const references = (db: Database.Database, snapshotAt: number): BackupBlob[] => db.prepare(`
  SELECT b.sha256,b.size_bytes AS size,b.storage_key AS storageKey FROM blobs b WHERE
  EXISTS (SELECT 1 FROM nodes n WHERE n.blob_sha256=b.sha256) OR
  EXISTS (SELECT 1 FROM public_assets a WHERE a.blob_sha256=b.sha256 AND
    (a.state='ready' OR a.protected_until>? OR EXISTS
      (SELECT 1 FROM release_items i JOIN release_batches r ON r.id=i.batch_id WHERE i.asset_id=a.id AND r.protected=1)))
  ORDER BY b.sha256`).all(snapshotAt) as BackupBlob[];

const schemaVersions = (db: Database.Database): { version: string; sha256: string }[] =>
  db.prepare('SELECT version,sha256 FROM schema_migrations ORDER BY version').all() as { version: string; sha256: string }[];

function checkDatabase(db: Database.Database): void {
  const integrity: unknown = db.pragma('integrity_check', { simple: true });
  const foreignKeys: unknown = db.pragma('foreign_key_check');
  if (integrity !== 'ok' || !Array.isArray(foreignKeys) || foreignKeys.length) throw new Error('Backup database integrity check failed');
}

async function ensureCopied(source: string, destination: string, expected: BackupBlob, runtime = false): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: runtime ? 0o750 : 0o700 });
  const info = await lstat(source);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Backup source is not a regular file');
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  await chmod(destination, runtime ? 0o640 : 0o600);
  const actual = await digestFile(destination);
  if (actual.size !== expected.size || actual.sha256 !== expected.sha256) throw new Error('Backup blob digest mismatch');
  await syncFile(destination);
  await syncDirectory(dirname(destination));
}

function claimBackup(ctx: AppContext, id: string, ownerId: string): void {
  ctx.db.transaction(() => {
    const blocking = ctx.db.prepare("SELECT id FROM jobs WHERE ((type='backup' AND state IN ('queued','running')) OR (type IN ('gc','reconcile') AND state='running')) AND id<>? LIMIT 1").get(id);
    if (blocking) fail(409, 'MAINTENANCE_BUSY', '已有备份或清理任务，请稍后重试', true);
    const existing = ctx.db.prepare('SELECT type,state FROM jobs WHERE id=?').get(id) as { type: string; state: string } | undefined;
    if (existing && (existing.type !== 'backup' || !['queued', 'running', 'failed'].includes(existing.state))) fail(409, 'JOB_CONFLICT', '备份任务已结束或标识不可复用');
    if (!existing) ctx.db.prepare("INSERT INTO jobs(id,type,state,payload_json,lease_until,created_at,updated_at) VALUES (?,'backup','running',?,?,?,?)")
      .run(id, JSON.stringify({ ownerId }), Date.now() + 30000, Date.now(), Date.now());
    else ctx.db.prepare("UPDATE jobs SET state='running',lease_until=?,updated_at=? WHERE id=?").run(Date.now() + 30000, Date.now(), id);
  }).immediate();
}

export async function createBackup(ctx: AppContext, jobId: string = randomUUID(), ownerId = 'system'): Promise<BackupVerification> {
  claimBackup(ctx, jobId, ownerId);
  const directory = resolve(ctx.config.backupLocalDir, `${Date.now()}-${jobId}-${randomUUID().slice(0, 8)}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const heartbeat = setInterval(() => {
    if (!ctx.db.open) return;
    ctx.db.prepare("UPDATE jobs SET lease_until=?,updated_at=? WHERE id=? AND state='running'").run(Date.now() + 30000, Date.now(), jobId);
  }, 5000);
  heartbeat.unref();
  try {
    const databasePath = resolve(directory, 'metadata.sqlite');
    await checkDisk(directory, 0, ctx.config.minFreeDiskBytes, ctx.config.minFreeDiskPercent);
    await ctx.db.backup(databasePath);
    await chmod(databasePath, 0o600);
    const snapshotAt = Date.now();
    const snapshot = new Database(databasePath, { readonly: true, fileMustExist: true });
    let blobs: BackupBlob[];
    let schema: BackupManifest['schema'];
    try { checkDatabase(snapshot); blobs = references(snapshot, snapshotAt); schema = schemaVersions(snapshot); }
    finally { snapshot.close(); }
    for (const blob of blobs) {
      if (blob.storageKey !== storageKey(blob.sha256)) throw new Error('Unexpected blob storage key');
      await checkDisk(directory, blob.size, ctx.config.minFreeDiskBytes, ctx.config.minFreeDiskPercent);
      await ensureCopied(blobFile(ctx.config.dataRoot, blob.sha256), blobFile(directory, blob.sha256), blob);
    }
    await syncFile(databasePath);
    const databaseDigest = await digestFile(databasePath);
    const manifest: BackupManifest = {
      formatVersion: 1, id: jobId, createdAt: iso(Date.now()), snapshotAt: iso(snapshotAt),
      database: { file: 'metadata.sqlite', ...databaseDigest }, schema, blobs,
      config: { adminOrigin: ctx.config.adminOrigin, downloadOrigin: ctx.config.downloadOrigin,
        trashRetentionDays: ctx.config.trashRetentionDays, transferBudgetTimezone: ctx.config.transferBudgetTimezone },
    };
    const pending = resolve(directory, 'manifest.pending.json');
    await writeFile(pending, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await syncFile(pending);
    await rename(pending, resolve(directory, 'manifest.json'));
    await syncDirectory(directory);
    const result: BackupVerification = { id: jobId, path: directory, blobs: blobs.length,
      bytes: blobs.reduce((sum, blob) => sum + blob.size, databaseDigest.size), snapshotAt: manifest.snapshotAt, verifiedAt: iso(Date.now()) };
    const { path: _path, ...publicResult } = result;
    let prunedBackups = 0;
    // Retention is opt-in (BACKUP_RETENTION_COUNT > 0) and must never fail an already verified backup.
    try { prunedBackups = await pruneBackups(ctx, directory); } catch { prunedBackups = 0; }
    ctx.db.prepare("UPDATE jobs SET state='succeeded',result_json=?,lease_until=NULL,updated_at=? WHERE id=?").run(JSON.stringify({ ...publicResult, prunedBackups }), Date.now(), jobId);
    return result;
  } catch (error) {
    ctx.db.prepare("UPDATE jobs SET state='failed',error_code='BACKUP_FAILED',lease_until=NULL,updated_at=? WHERE id=?").run(Date.now(), jobId);
    throw error;
  } finally { clearInterval(heartbeat); }
}

function parseManifest(value: unknown): BackupManifest {
  if (!isRecord(value) || value.formatVersion !== 1 || typeof value.id !== 'string' ||
      typeof value.createdAt !== 'string' || typeof value.snapshotAt !== 'string' ||
      !Number.isFinite(Date.parse(value.snapshotAt)) || !isRecord(value.database) ||
      value.database.file !== 'metadata.sqlite' || typeof value.database.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.database.sha256) || !Number.isSafeInteger(value.database.size) ||
      !Array.isArray(value.blobs) || !Array.isArray(value.schema) || !isRecord(value.config)) throw new Error('Invalid backup manifest');
  const entries = value.blobs.map((item: unknown): BackupBlob => {
    if (!isRecord(item) || typeof item.sha256 !== 'string' || typeof item.storageKey !== 'string' ||
      typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 0 ||
      item.storageKey !== storageKey(item.sha256)) throw new Error('Invalid manifest blob');
    return { sha256: item.sha256, size: item.size, storageKey: item.storageKey };
  });
  if (new Set(entries.map(blob => blob.sha256)).size !== entries.length) throw new Error('Duplicate manifest blob');
  const schema = value.schema.map((item: unknown) => {
    if (!isRecord(item) || typeof item.version !== 'string' || typeof item.sha256 !== 'string') throw new Error('Invalid schema record');
    return { version: item.version, sha256: item.sha256 };
  });
  const { adminOrigin, downloadOrigin, trashRetentionDays, transferBudgetTimezone } = value.config;
  if (typeof adminOrigin !== 'string' || typeof downloadOrigin !== 'string' || typeof trashRetentionDays !== 'number' || typeof transferBudgetTimezone !== 'string') throw new Error('Invalid manifest configuration');
  if (typeof value.database.size !== 'number' || value.database.size < 0) throw new Error('Invalid database size');
  return { formatVersion: 1, id: value.id, createdAt: value.createdAt, snapshotAt: value.snapshotAt,
    database: { file: 'metadata.sqlite', sha256: value.database.sha256, size: value.database.size }, schema, blobs: entries,
    config: { adminOrigin, downloadOrigin, trashRetentionDays, transferBudgetTimezone } };
}

export async function readManifest(directory: string): Promise<BackupManifest> {
  const file = resolve(directory, 'manifest.json');
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024 * 1024) throw new Error('Invalid backup manifest file');
  const value: unknown = JSON.parse(await readFile(file, 'utf8'));
  return parseManifest(value);
}

export async function verifyBackup(directory: string): Promise<BackupVerification> {
  const root = resolve(directory);
  const manifest = await readManifest(root);
  const databasePath = resolve(root, 'metadata.sqlite');
  const digest = await digestFile(databasePath);
  if (digest.sha256 !== manifest.database.sha256 || digest.size !== manifest.database.size) throw new Error('Backup database digest mismatch');
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    checkDatabase(db);
    const required = references(db, Date.parse(manifest.snapshotAt));
    const entries = new Map(manifest.blobs.map(blob => [blob.sha256, blob]));
    if (JSON.stringify(schemaVersions(db)) !== JSON.stringify(manifest.schema)) throw new Error('Backup schema manifest mismatch');
    if (required.some(blob => entries.get(blob.sha256)?.size !== blob.size || entries.get(blob.sha256)?.storageKey !== blob.storageKey)) throw new Error('Backup manifest omits a referenced blob');
  } finally { db.close(); }
  for (const blob of manifest.blobs) {
    const actual = await digestFile(blobFile(root, blob.sha256));
    if (actual.sha256 !== blob.sha256 || actual.size !== blob.size) throw new Error('Backup blob digest mismatch');
  }
  return { id: manifest.id, path: root, blobs: manifest.blobs.length,
    bytes: manifest.blobs.reduce((sum, blob) => sum + blob.size, digest.size), snapshotAt: manifest.snapshotAt, verifiedAt: iso(Date.now()) };
}

export async function restoreBackup(directory: string, target: string): Promise<Record<string, unknown>> {
  const started = Date.now();
  const verified = await verifyBackup(directory);
  const manifest = await readManifest(directory);
  const destination = resolve(target);
  const parent = resolve(directory);
  const insideBackup = relative(parent, destination);
  if (insideBackup === '' || (!insideBackup.startsWith(`..${sep}`) && insideBackup !== '..' && !isAbsolute(insideBackup))) throw new Error('Restore target must be outside the backup directory');
  await mkdir(dirname(destination), { recursive: true });
  await mkdir(destination, { mode: 0o750 }); // EEXIST is intentional: never overwrite any existing directory.
  await mkdir(resolve(destination, 'metadata'), { mode: 0o700 });
  const databasePath = resolve(destination, 'metadata/cloud-drive.db');
  await copyFile(resolve(directory, 'metadata.sqlite'), databasePath, constants.COPYFILE_EXCL);
  await chmod(databasePath, 0o600);
  for (const blob of manifest.blobs) await ensureCopied(blobFile(directory, blob.sha256), blobFile(destination, blob.sha256), blob, true);
  const restored = new Database(databasePath, { fileMustExist: true });
  try {
    restored.pragma('foreign_keys=ON');
    checkDatabase(restored);
    restored.transaction(() => {
      restored.prepare('DELETE FROM sessions').run();
      restored.prepare('UPDATE api_tokens SET revoked_at=? WHERE revoked_at IS NULL').run(Date.now());
      if(restored.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_download_tokens'").get())restored.prepare('UPDATE workspace_download_tokens SET revoked_at=? WHERE revoked_at IS NULL').run(Date.now());
      restored.prepare("UPDATE upload_sessions SET state='cancelled',reserved_bytes=0,updated_at=? WHERE state NOT IN ('completed','cancelled','expired','failed')").run(Date.now());
      restored.prepare("DELETE FROM upload_parts WHERE session_id IN (SELECT id FROM upload_sessions WHERE state<>'completed')").run();
      restored.prepare("UPDATE jobs SET state='cancelled',lease_until=NULL,error_code='RESTORED_SNAPSHOT',updated_at=? WHERE state IN ('queued','running')").run(Date.now());
    }).immediate();
    restored.pragma('wal_checkpoint(TRUNCATE)');
  } finally { restored.close(); }
  await syncFile(databasePath);
  const receipt = { ...verified, path: destination, restoredAt: iso(Date.now()), durationMs: Date.now() - started,
    sessionsRevoked: true, tokensRevoked: true, pendingUploadsCancelled: true };
  await writeFile(resolve(destination, 'restore-receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await syncDirectory(destination);
  return receipt;
}

export async function verifyRestoredDirectory(directory: string): Promise<Record<string, unknown>> {
  const root = resolve(directory);
  const db = new Database(resolve(root, 'metadata/cloud-drive.db'), { readonly: true, fileMustExist: true });
  let blobs: BackupBlob[];
  try { checkDatabase(db); blobs = references(db, Date.now()); } finally { db.close(); }
  for (const blob of blobs) {
    if (blob.storageKey !== storageKey(blob.sha256)) throw new Error('Unexpected restored blob path');
    const actual = await digestFile(blobFile(root, blob.sha256));
    if (actual.sha256 !== blob.sha256 || actual.size !== blob.size) throw new Error('Restored blob digest mismatch');
  }
  return { path: root, blobs: blobs.length, bytes: blobs.reduce((sum, blob) => sum + blob.size, 0), verifiedAt: iso(Date.now()) };
}

// Only directories that live directly in backupLocalDir and carry a valid manifest are ever pruned;
// anything else found there is left untouched. Disabled by default (BACKUP_RETENTION_COUNT=0).
async function pruneBackups(ctx: AppContext, newest: string): Promise<number> {
  const keep = ctx.config.backupRetentionCount ?? 0;
  if (keep <= 0) return 0;
  const root = resolve(ctx.config.backupLocalDir);
  const candidates: { path: string; snapshotAt: number }[] = [];
  for (const directory of await listBackups(root)) {
    const candidatePath = resolve(directory);
    if (candidatePath === resolve(newest) || dirname(candidatePath) !== root) continue;
    try {
      const manifest = await readManifest(candidatePath);
      candidates.push({ path: candidatePath, snapshotAt: Date.parse(manifest.snapshotAt) });
    } catch { /* not a verified backup directory: never delete */ }
  }
  candidates.sort((a, b) => b.snapshotAt - a.snapshotAt);
  let pruned = 0;
  for (const candidate of candidates.slice(Math.max(0, keep - 1))) {
    await rm(candidate.path, { recursive: true, force: true });
    pruned += 1;
  }
  return pruned;
}

export async function listBackups(directory: string): Promise<string[]> {
  try {
    const names = await readdir(directory, { withFileTypes: true });
    return names.filter(item => item.isDirectory() && !item.isSymbolicLink()).map(item => resolve(directory, item.name));
  } catch (error) { if (errorCode(error) === 'ENOENT') return []; throw error; }
}
