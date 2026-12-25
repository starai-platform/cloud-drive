import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../apps/api/src/config.js';
import { openDatabase, migrateDatabase } from '../apps/api/src/db.js';
import type { AppContext } from '../apps/api/src/context.js';
import { initializeStorage } from '../apps/api/src/storage.js';
import { createBackup, verifyBackup, restoreBackup, verifyRestoredDirectory } from '../apps/api/src/operations/backup.js';
import { applyGc, planGc } from '../apps/api/src/operations/gc.js';
import { collectLogs, collectorHealth, metricsRange, metricsSummary } from '../apps/api/src/operations/metrics.js';
import { blobFile, storageKey } from '../apps/api/src/operations/shared.js';
import { runMaintenance } from '../apps/api/src/operations/maintenance.js';

const fixtures: AppContext[] = [];

async function fixture(): Promise<AppContext> {
  const dataRoot = await mkdtemp(resolve(tmpdir(), 'cloud-drive-ops-'));
  const config = loadConfig({ APP_DATA_ROOT: dataRoot, MIN_FREE_DISK_BYTES: '0', MIN_FREE_DISK_PERCENT: '0',
    LOG_SOURCE_DOWNLOAD: resolve(dataRoot, 'logs/download.access.log'), LOG_SOURCE_ADMIN: resolve(dataRoot, 'logs/admin.access.log') });
  await initializeStorage(dataRoot);
  await mkdir(resolve(dataRoot, 'logs'));
  await writeFile(config.logSourceDownload, '');
  await writeFile(config.logSourceAdmin, '');
  const db = openDatabase(config);
  migrateDatabase(db);
  db.prepare("INSERT INTO users(id,username,username_key,password_hash,role,created_at,updated_at) VALUES ('admin','admin','admin','test-only','admin',?,?)").run(Date.now(), Date.now());
  const ctx: AppContext = { db, config, auth: () => { throw new Error('HTTP not used'); }, audit: () => undefined };
  fixtures.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of fixtures.splice(0)) {
    ctx.db.close();
    const root = resolve(ctx.config.dataRoot);
    if (!root.startsWith(`${resolve(tmpdir())}${sep}cloud-drive-ops-`)) throw new Error('Unsafe fixture cleanup path');
    await rm(root, { recursive: true, force: true });
  }
});

const logLine = (status: number, bodyBytes: number, options: { path?: string; method?: string } = {}): string => JSON.stringify({
  time: '2026-12-22T06:12:00+00:00', origin: 'download.example.com', method: options.method ?? 'GET',
  path: options.path ?? '/general/win/ui-test.zip', status, body_bytes_sent: bodyBytes, bytes_sent: bodyBytes + 100, traffic_class: '-',
});

const range = (): ReturnType<typeof metricsRange> => metricsRange({ from: '2026-12-22T00:00:00Z', to: '2026-12-23T00:00:00Z' }, 'Asia/Shanghai');

async function addBlob(ctx: AppContext, bytes: Buffer, node = true, createdAt = Date.now()): Promise<string> {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const path = blobFile(ctx.config.dataRoot, sha256);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  ctx.db.prepare("INSERT INTO blobs(sha256,size_bytes,storage_key,state,created_at) VALUES (?,?,?,'ready',?)").run(sha256, bytes.length, storageKey(sha256), createdAt);
  if (node) ctx.db.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,blob_sha256,created_by,created_at,updated_at) VALUES (?,'root','file',?,?,?,'admin',?,?)")
    .run(randomUUID(), `test-${sha256.slice(0, 8)}.zip`, `test-${sha256.slice(0, 8)}.zip`, sha256, createdAt, createdAt);
  return sha256;
}

describe('Nginx actual-byte collector', () => {
  it('persists only complete lines and never duplicates bytes across restart/repeated polls', async () => {
    const ctx = await fixture();
    const second = logLine(206, 3);
    await writeFile(ctx.config.logSourceDownload, `${logLine(200, 8)}\n${second.slice(0, 40)}`);
    await collectLogs(ctx);
    expect(metricsSummary(ctx, range())).toMatchObject({ bodyBytes: 8, totalBytes: 108, requests: 1 });
    await appendFile(ctx.config.logSourceDownload, `${second.slice(40)}\nmalformed json\n${logLine(304, 0, { method: 'HEAD' })}\n`);
    await collectLogs(ctx);
    await collectLogs(ctx);
    expect(metricsSummary(ctx, range())).toMatchObject({ bodyBytes: 11, totalBytes: 311, requests: 3 });
    expect(metricsSummary(ctx, { ...range(), interval: 'hour' })).toMatchObject({ precision: 'hour', series: [{ hourUtc: '2026-12-22T06:00:00.000Z', bodyBytes: 11 }] });
    expect(collectorHealth(ctx).malformedLines).toBe(1);
    const cursor = ctx.db.prepare('SELECT offset_bytes FROM log_cursors WHERE source=?').get(ctx.config.logSourceDownload) as { offset_bytes: number };
    expect(cursor.offset_bytes).toBe((await readFile(ctx.config.logSourceDownload)).length);
  });

  it('drains renamed inode then new file, counts aborted transfers, ignores admin JSON', async () => {
    const ctx = await fixture();
    await writeFile(ctx.config.logSourceDownload, `${logLine(200, 5)}\n`);
    await collectLogs(ctx);
    await rename(ctx.config.logSourceDownload, `${ctx.config.logSourceDownload}.1`);
    await appendFile(`${ctx.config.logSourceDownload}.1`, `${logLine(499, 7)}\n`);
    await writeFile(ctx.config.logSourceDownload, `${logLine(206, 2)}\n`);
    await writeFile(ctx.config.logSourceAdmin, `${logLine(200, 999, { path: '/api/v1/files' })}\n${logLine(200, 4, { path: '/api/v1/files/private-file/content' })}\n`);
    await collectLogs(ctx);
    await collectLogs(ctx);
    expect(metricsSummary(ctx, range())).toMatchObject({ bodyBytes: 18, requests: 4, errors: 1 });
    expect(collectorHealth(ctx).warnings).toEqual([]);
  });

  it('reports a statistics gap when a cursor inode disappears', async () => {
    const ctx = await fixture();
    await writeFile(ctx.config.logSourceDownload, `${logLine(200, 5)}\n`);
    await collectLogs(ctx);
    await rename(ctx.config.logSourceDownload, `${ctx.config.logSourceDownload}.gone`);
    // Keep the old inode allocated until the replacement exists on Linux.
    await writeFile(ctx.config.logSourceDownload, `${logLine(206, 2)}\n`);
    await rm(`${ctx.config.logSourceDownload}.gone`);
    await collectLogs(ctx);
    expect(collectorHealth(ctx).warnings.join()).toContain('统计缺口');
  });

  it('rolls back cursor advancement when aggregation fails, then retries exactly once', async () => {
    const ctx = await fixture();
    await writeFile(ctx.config.logSourceDownload, `${logLine(200, 9)}\n`);
    ctx.db.exec("CREATE TRIGGER reject_aggregate BEFORE INSERT ON download_aggregates BEGIN SELECT RAISE(ABORT,'fixture failure'); END;");
    await collectLogs(ctx);
    expect(ctx.db.prepare('SELECT offset_bytes FROM log_cursors WHERE source=?').get(ctx.config.logSourceDownload)).toBeUndefined();
    ctx.db.exec('DROP TRIGGER reject_aggregate');
    await collectLogs(ctx);
    await collectLogs(ctx);
    expect(metricsSummary(ctx, range())).toMatchObject({ bodyBytes: 9, requests: 1 });
  });
});

describe('online backup and isolated restore', () => {
  it('backs up committed WAL data, verifies all referenced bytes, restores without reviving credentials', async () => {
    const ctx = await fixture();
    const sha256 = await addBlob(ctx, Buffer.from('immutable zip fixture\u0000\u0001'));
    ctx.db.prepare("INSERT INTO sessions VALUES ('session','admin',1,'csrf',?,?,?)").run(Date.now(), Date.now() + 3600000, Date.now());
    ctx.db.prepare("INSERT INTO api_tokens(id,token_hash,display_prefix,label,owner_id,scopes_json,prefixes_json,expires_at,created_at) VALUES ('token','digest','display','backup-test','admin','[]','[]',?,?)").run(Date.now() + 3600000, Date.now());
    const backup = await createBackup(ctx);
    expect(await verifyBackup(backup.path)).toMatchObject({ blobs: 1 });
    const publicJob = ctx.db.prepare('SELECT result_json FROM jobs WHERE id=?').get(backup.id) as { result_json: string };
    expect(publicJob.result_json).not.toContain(backup.path);
    const target = resolve(ctx.config.dataRoot, 'isolated-restore');
    expect(await restoreBackup(backup.path, target)).toMatchObject({ sessionsRevoked: true, tokensRevoked: true });
    expect(await verifyRestoredDirectory(target)).toMatchObject({ blobs: 1 });
    expect(await readFile(blobFile(target, sha256))).toEqual(await readFile(blobFile(ctx.config.dataRoot, sha256)));
    await expect(restoreBackup(backup.path, target)).rejects.toThrow();
    await writeFile(blobFile(backup.path, sha256), 'corrupted');
    await expect(verifyBackup(backup.path)).rejects.toThrow('digest mismatch');
  });

  it('rejects a manifest that omits a snapshot reference', async () => {
    const ctx = await fixture();
    await addBlob(ctx, Buffer.from('required'));
    const backup = await createBackup(ctx);
    const path = resolve(backup.path, 'manifest.json');
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (typeof value !== 'object' || !value) throw new Error('invalid fixture');
    await writeFile(path, JSON.stringify({ ...value, blobs: [] }));
    await expect(verifyBackup(backup.path)).rejects.toThrow('omits a referenced blob');
  });
});

describe('garbage collection plan/apply', () => {
  it('enforces grace, rechecks late references and makes interrupted unlink retries safe', async () => {
    const ctx = await fixture();
    const now = Date.now();
    const orphan = await addBlob(ctx, Buffer.from('old-orphan'), false, now - 3 * 86400000);
    const referencedLater = await addBlob(ctx, Buffer.from('late-reference'), false, now - 3 * 86400000);
    const plan = planGc(ctx, 'admin', now);
    expect(plan.items).toHaveLength(2);
    expect(() => applyGc(ctx, plan.id, now)).toThrow('宽限期');
    ctx.db.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,blob_sha256,created_by,created_at,updated_at) VALUES ('late','root','file','late','late',?,'admin',?,?)").run(referencedLater, now, now);
    const result = applyGc(ctx, plan.id, now + 86400001);
    expect(result).toMatchObject({ removed: [orphan], skipped: [referencedLater] });
    await expect(readFile(blobFile(ctx.config.dataRoot, orphan))).rejects.toThrow();
    expect((await readFile(blobFile(ctx.config.dataRoot, referencedLater))).toString()).toBe('late-reference');
    expect(applyGc(ctx, plan.id, now + 86400002)).toEqual(result);
  });

  it('preserves public-ready/protected assets and blocks GC during backup leases', async () => {
    const ctx = await fixture();
    const now = Date.now();
    const ready = await addBlob(ctx, Buffer.from('public'), false, now - 3 * 86400000);
    ctx.db.prepare("INSERT INTO public_assets(id,object_key,blob_sha256,size_bytes,state,created_by,created_at) VALUES ('asset','general/win/a.zip',?,6,'ready','admin',?)").run(ready, now - 3 * 86400000);
    expect(planGc(ctx, 'admin', now).items).toEqual([]);
    ctx.db.prepare("INSERT INTO jobs(id,type,state,payload_json,lease_until,created_at,updated_at) VALUES ('backup-lock','backup','running','{}',?,?,?)").run(now + 30000, now, now);
    expect(() => planGc(ctx)).toThrow('存在上传校验');
  });
});

describe('persistent maintenance lifecycle', () => {
  it('purges expired trash with reference protection, expires history and registers crash orphans without deleting bytes', async () => {
    const ctx = await fixture();
    const now = Date.now();
    const old = now - 31 * 86400000;
    const privateHash = await addBlob(ctx, Buffer.from('expired private'), true, old);
    const publicHash = await addBlob(ctx, Buffer.from('protected public'), true, old);
    ctx.db.prepare('UPDATE nodes SET deleted_at=?,trash_group=id WHERE blob_sha256 IN (?,?)').run(old, privateHash, publicHash);
    ctx.db.prepare("INSERT INTO public_assets(id,object_key,blob_sha256,size_bytes,state,created_by,created_at) VALUES ('protected','general/win/protected.zip',?,16,'ready','admin',?)").run(publicHash, old);
    ctx.db.prepare("INSERT INTO audit_events(actor_type,action,result,request_id,created_at) VALUES ('system','expired','success','old',?)").run(now - 181 * 86400000);
    ctx.db.prepare("INSERT INTO download_aggregates(hour_utc,origin,object_key,method,status,request_count,body_bytes,total_bytes) VALUES ('2020-01-01T00:00:00.000Z','download','old','GET',200,1,1,1)").run();
    const bytes = Buffer.from('hardlink committed before database crash');
    const orphan = createHash('sha256').update(bytes).digest('hex');
    const path = blobFile(ctx.config.dataRoot, orphan);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    await utimes(path, new Date(now - 2 * 86400000), new Date(now - 2 * 86400000));
    const result = await runMaintenance(ctx);
    expect(result).toMatchObject({ trash: { groups: 1, nodes: 1, protectedGroups: 1 }, lifecycle: { audit: 1, aggregates: 1 }, orphans: { registered: 1 } });
    expect(ctx.db.prepare('SELECT id FROM nodes WHERE blob_sha256=?').get(privateHash)).toBeUndefined();
    expect(ctx.db.prepare('SELECT id FROM nodes WHERE blob_sha256=?').get(publicHash)).toBeDefined();
    expect(ctx.db.prepare('SELECT state FROM blobs WHERE sha256=?').get(orphan)).toEqual({ state: 'gc_pending' });
    expect(await readFile(path)).toEqual(bytes);
  });
});
