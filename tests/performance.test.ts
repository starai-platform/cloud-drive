import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../apps/api/src/config.js';
import { migrateDatabase, openDatabase } from '../apps/api/src/db.js';
import { createUser } from '../apps/api/src/auth.js';
import { createApp } from '../apps/api/src/app.js';
import { initializeStorage } from '../apps/api/src/storage.js';
import { queueJob, registerJobHandler, registerJobs } from '../apps/api/src/jobs.js';
import { nodePath, nodePaths } from '../apps/api/src/files/shared.js';
import { createBackup } from '../apps/api/src/operations/backup.js';
import { storageKey } from '../apps/api/src/operations/shared.js';
import type { AppContext } from '../apps/api/src/context.js';

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const roots: string[] = [];
const tempRoot = async (prefix: string): Promise<string> => {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(directory);
  return directory;
};
afterAll(async () => {
  for (const directory of roots.splice(0)) if (path.dirname(directory) === tmpdir()) await rm(directory, { recursive: true, force: true });
});

describe('batched node paths keep list responses identical', () => {
  let directory: string; let db: Database.Database; let app: FastifyInstance; let config: ReturnType<typeof loadConfig>;
  const host = 'drive.test'; const origin = 'http://drive.test';

  it('resolves every path in one recursive query and encodes nested download URLs', async () => {
    directory = await tempRoot('cloud-drive-paths-');
    config = loadConfig({ APP_DATA_ROOT: directory, ADMIN_ORIGIN: origin, DOWNLOAD_ORIGIN: 'http://download.test', MIN_FREE_DISK_BYTES: '0', MIN_FREE_DISK_PERCENT: '0' });
    db = openDatabase(config); migrateDatabase(db);
    const adminId = await createUser(db, 'admin', 'safe-test-password');
    app = await createApp({ config, db, logger: false });
    try {
      const now = Date.now();
      const workspace = db.prepare("SELECT id,root_id FROM workspaces WHERE id='default'").get() as { id: string; root_id: string };
      const ids = { a: randomUUID(), b: randomUUID(), file: randomUUID() };
      const workspaceId = workspace.id;
      const sha256 = 'c'.repeat(64);
      db.prepare("INSERT INTO blobs(sha256,size_bytes,storage_key,state,created_at) VALUES (?,3,?,'ready',?)").run(sha256, storageKey(sha256), now);
      const insert = db.prepare('INSERT INTO nodes(id,parent_id,kind,name,name_key,blob_sha256,workspace_id,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
      insert.run(ids.a, workspace.root_id, 'folder', '目录 甲', '目录 甲', null, workspaceId, adminId, now, now);
      insert.run(ids.b, ids.a, 'folder', '子目录', '子目录', null, workspaceId, adminId, now, now);
      insert.run(ids.file, ids.b, 'file', 'f.bin', 'f.bin', sha256, workspaceId, adminId, now, now);
      const ctx: AppContext = { db, config, auth: () => { throw new Error('not used'); }, audit: () => undefined };
      const idsInTree = [workspace.root_id, ids.a, ids.b, ids.file];
      const batch = nodePaths(ctx, idsInTree);
      for (const id of idsInTree) expect(batch.get(id)).toBe(nodePath(ctx, id));
      expect(batch.get(ids.file)).toBe('目录 甲/子目录/f.bin');

      const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { host, origin }, payload: { username: 'admin', password: 'safe-test-password' }, remoteAddress: '10.0.0.5' });
      expect(login.statusCode, login.body).toBe(200);
      const headers = { host, origin, cookie: login.cookies.map(item => `${item.name}=${item.value}`).join('; '), 'x-csrf-token': login.json().data.csrfToken as string };
      const listing = await app.inject({ url: `/api/v1/files?workspaceId=${workspaceId}&parentId=${ids.b}`, headers });
      expect(listing.statusCode, listing.body).toBe(200);
      const item = (listing.json().data.items as { id: string; downloadUrl: string | null }[])[0];
      expect(item?.id).toBe(ids.file);
      expect(item?.downloadUrl).toBe(`http://download.test/d/${workspaceId}/${['目录 甲', '子目录', 'f.bin'].map(encodeURIComponent).join('/')}`);
      const rootNode = await app.inject({ url: `/api/v1/files/${workspace.root_id}`, headers });
      expect(rootNode.json().data).toMatchObject({ id: workspace.root_id, name: '默认空间', parentId: null, downloadUrl: null });
    } finally { await app.close(); db.close(); }
  });
});

describe('per-type job lanes', () => {
  it('lets another job type finish while a slow job type is still in flight', async () => {
    const directory = await tempRoot('cloud-drive-lanes-');
    const config = loadConfig({ APP_DATA_ROOT: directory, ADMIN_ORIGIN: 'http://drive.test', DOWNLOAD_ORIGIN: 'http://download.test', MIN_FREE_DISK_BYTES: '0', MIN_FREE_DISK_PERCENT: '0' });
    const db = openDatabase(config); migrateDatabase(db);
    const ctx: AppContext = { db, config, auth: () => { throw new Error('not used'); }, audit: () => undefined };
    const app = Fastify({ logger: false });
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    registerJobHandler(ctx, 'verify', async () => { await gate; return { slow: true }; });
    registerJobHandler(ctx, 'reconcile', async () => ({ fast: true }));
    await registerJobs(app, ctx);
    await app.ready();
    const stateOf = (id: string): string => (db.prepare('SELECT state FROM jobs WHERE id=?').get(id) as { state: string }).state;
    try {
      const slowId = queueJob(ctx, 'verify', 'slow:1', { ownerId: 'system' });
      for (let attempt = 0; attempt < 100 && stateOf(slowId) !== 'running'; attempt += 1) await sleep(10);
      expect(stateOf(slowId)).toBe('running');
      const fastId = queueJob(ctx, 'reconcile', 'fast:1', { ownerId: 'system' });
      for (let attempt = 0; attempt < 100 && stateOf(fastId) !== 'succeeded'; attempt += 1) await sleep(10);
      expect(stateOf(fastId)).toBe('succeeded');
      // The fast lane completed independently: the slow job is still waiting on its gate.
      expect(stateOf(slowId)).toBe('running');
      release?.();
      for (let attempt = 0; attempt < 100 && stateOf(slowId) !== 'succeeded'; attempt += 1) await sleep(10);
      expect(stateOf(slowId)).toBe('succeeded');
    } finally { release?.(); await app.close(); db.close(); }
  });

  it('keeps backup and maintenance mutually exclusive instead of failing the loser', async () => {
    const directory = await tempRoot('cloud-drive-gate-');
    const config = loadConfig({ APP_DATA_ROOT: directory, ADMIN_ORIGIN: 'http://drive.test', DOWNLOAD_ORIGIN: 'http://download.test', MIN_FREE_DISK_BYTES: '0', MIN_FREE_DISK_PERCENT: '0' });
    const db = openDatabase(config); migrateDatabase(db);
    const ctx: AppContext = { db, config, auth: () => { throw new Error('not used'); }, audit: () => undefined };
    const app = Fastify({ logger: false });
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    registerJobHandler(ctx, 'backup', async () => { await gate; return { backup: true }; });
    registerJobHandler(ctx, 'reconcile', async () => ({ reconcile: true }));
    await registerJobs(app, ctx);
    await app.ready();
    const stateOf = (id: string): string => (db.prepare('SELECT state FROM jobs WHERE id=?').get(id) as { state: string }).state;
    try {
      const backupId = queueJob(ctx, 'backup', 'backup:1', { ownerId: 'system' });
      const reconcileId = queueJob(ctx, 'reconcile', 'reconcile:1', { ownerId: 'system' });
      for (let attempt = 0; attempt < 100 && stateOf(backupId) !== 'running'; attempt += 1) await sleep(10);
      await sleep(400);
      expect(stateOf(backupId)).toBe('running');
      expect(stateOf(reconcileId)).toBe('queued');
      release?.();
      for (let attempt = 0; attempt < 100 && stateOf(reconcileId) !== 'succeeded'; attempt += 1) await sleep(10);
      expect(stateOf(reconcileId)).toBe('succeeded');
      expect(stateOf(backupId)).toBe('succeeded');
    } finally { release?.(); await app.close(); db.close(); }
  });
});

describe('backup retention and SQLite synchronous mode', () => {
  const fixture = async (env: NodeJS.ProcessEnv): Promise<AppContext> => {
    const dataRoot = await tempRoot('cloud-drive-retention-');
    const config = loadConfig({ APP_DATA_ROOT: dataRoot, MIN_FREE_DISK_BYTES: '0', MIN_FREE_DISK_PERCENT: '0', ...env });
    await initializeStorage(dataRoot);
    const db = openDatabase(config); migrateDatabase(db);
    db.prepare("INSERT INTO users(id,username,username_key,password_hash,role,created_at,updated_at) VALUES ('admin','admin','admin','test-only','admin',?,?)").run(Date.now(), Date.now());
    return { db, config, auth: () => { throw new Error('not used'); }, audit: () => undefined };
  };

  it('keeps every backup when retention is disabled and prunes only verified backups when enabled', async () => {
    const unlimited = await fixture({});
    try {
      const kept = [await createBackup(unlimited), await createBackup(unlimited), await createBackup(unlimited)];
      for (const backup of kept) await expect(stat(backup.path)).resolves.toBeTruthy();
    } finally { unlimited.db.close(); }

    const limited = await fixture({ BACKUP_RETENTION_COUNT: '2' });
    try {
      const foreign = path.resolve(limited.config.backupLocalDir, 'manual-copy');
      await mkdir(foreign, { recursive: true });
      await writeFile(path.join(foreign, 'manifest.json'), '{"note":"not created by the backup runner"}');
      const first = await createBackup(limited);
      await sleep(5);
      const second = await createBackup(limited);
      await sleep(5);
      const third = await createBackup(limited);
      await expect(stat(first.path)).rejects.toThrow();
      await expect(stat(second.path)).resolves.toBeTruthy();
      await expect(stat(third.path)).resolves.toBeTruthy();
      expect(await readFile(path.join(foreign, 'manifest.json'), 'utf8')).toContain('not created by the backup runner');
    } finally { limited.db.close(); }
  });

  it('defaults to FULL synchronous and accepts NORMAL only as an explicit choice', async () => {
    const base = { APP_DATA_ROOT: path.join(tmpdir(), 'cloud-drive-config-check') };
    expect(loadConfig(base).sqliteSynchronous).toBe('FULL');
    expect(loadConfig({ ...base, SQLITE_SYNCHRONOUS: 'normal' }).sqliteSynchronous).toBe('NORMAL');
    expect(() => loadConfig({ ...base, SQLITE_SYNCHRONOUS: 'OFF' })).toThrow('SQLITE_SYNCHRONOUS');
    const full = await fixture({});
    const normal = await fixture({ SQLITE_SYNCHRONOUS: 'NORMAL' });
    try {
      expect(full.db.pragma('synchronous', { simple: true })).toBe(2);
      expect(normal.db.pragma('synchronous', { simple: true })).toBe(1);
    } finally { full.db.close(); normal.db.close(); }
  });
});
