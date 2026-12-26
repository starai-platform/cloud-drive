import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { loadConfig } from '../apps/api/src/config.js';
import { migrateDatabase, openDatabase } from '../apps/api/src/db.js';
import { createUser } from '../apps/api/src/auth.js';
import { createApp } from '../apps/api/src/app.js';
import type { AppContext } from '../apps/api/src/context.js';
import { runMaintenance } from '../apps/api/src/operations/maintenance.js';
import { applyStoredSettings } from '../apps/api/src/settings.js';
import { privateAddress } from '../apps/api/src/artifacts.js';

interface Session { cookie: string; csrf: string }
const host = 'drive.test'; const origin = 'http://drive.test';
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const digest = (value: Buffer): string => createHash('sha256').update(value).digest('hex');

describe('hardening: error codes, trust proxy, rate limits, audit IP, upload lifecycle', () => {
  let app: FastifyInstance; let db: Database.Database; let directory: string; let adminId: string;
  let config: ReturnType<typeof loadConfig>;

  const login = async (username: string, password: string, remoteAddress: string): Promise<Session> => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { host, origin }, payload: { username, password }, remoteAddress });
    expect(response.statusCode, response.body).toBe(200);
    return { cookie: response.cookies.map(item => `${item.name}=${item.value}`).join('; '), csrf: response.json().data.csrfToken as string };
  };
  const headers = (session: Session): Record<string, string> => ({ host, origin, cookie: session.cookie, 'x-csrf-token': session.csrf });

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cloud-drive-hardening-'));
    config = loadConfig({ APP_DATA_ROOT: directory, ADMIN_ORIGIN: origin, DOWNLOAD_ORIGIN: 'http://download.test', MIN_FREE_DISK_BYTES: '0', MIN_FREE_DISK_PERCENT: '0' });
    db = openDatabase(config); migrateDatabase(db);
    adminId = await createUser(db, 'admin', 'safe-test-password');
    await createUser(db, 'pw-user', 'pw-user-password-1');
    app = await createApp({ config, db, logger: false });
  });
  afterAll(async () => {
    await app?.close(); db?.close();
    if (directory && path.dirname(directory) === tmpdir()) await rm(directory, { recursive: true, force: true });
  });

  it('maps unique constraint violations to domain-specific conflict codes', async () => {
    const admin = await login('admin', 'safe-test-password', '10.0.0.1');
    const duplicateUser = await app.inject({ method: 'POST', url: '/api/v1/users', headers: headers(admin), payload: { username: 'admin', password: 'another-safe-password', role: 'viewer' } });
    expect(duplicateUser.statusCode).toBe(409); expect(duplicateUser.json().error.code).toBe('USERNAME_CONFLICT');
    const duplicateName = await app.inject({ method: 'POST', url: '/api/v1/workspaces', headers: headers(admin), payload: { name: '默认空间' } });
    expect(duplicateName.statusCode).toBe(409); expect(duplicateName.json().error.code).toBe('WORKSPACE_NAME_CONFLICT');
    const space = await app.inject({ method: 'POST', url: '/api/v1/workspaces', headers: headers(admin), payload: { name: '冲突空间', slug: 'taken-slug' } });
    expect(space.statusCode, space.body).toBe(201);
    const duplicateSlug = await app.inject({ method: 'POST', url: '/api/v1/workspaces', headers: headers(admin), payload: { name: '另一空间', slug: 'taken-slug' } });
    expect(duplicateSlug.statusCode).toBe(409); expect(duplicateSlug.json().error.code).toBe('WORKSPACE_SLUG_CONFLICT');
    const slugPatch = await app.inject({ method: 'PATCH', url: '/api/v1/workspaces/default', headers: headers(admin), payload: { slug: 'taken-slug', expectedRevision: 1 } });
    expect(slugPatch.statusCode).toBe(409); expect(slugPatch.json().error.code).toBe('WORKSPACE_SLUG_CONFLICT');
    const folder = await app.inject({ method: 'POST', url: '/api/v1/folders', headers: headers(admin), payload: { name: '重名目录', parentId: 'root' } });
    expect(folder.statusCode, folder.body).toBe(201);
    const duplicateFolder = await app.inject({ method: 'POST', url: '/api/v1/folders', headers: headers(admin), payload: { name: '重名目录', parentId: 'root' } });
    expect(duplicateFolder.statusCode).toBe(409); expect(duplicateFolder.json().error.code).toBe('NAME_CONFLICT');
  });

  it('rejects wildcard TRUST_PROXY values and accepts explicit proxy addresses', () => {
    const base = { APP_DATA_ROOT: directory, ADMIN_ORIGIN: origin, DOWNLOAD_ORIGIN: 'http://download.test' };
    for (const value of ['true', '*', '0.0.0.0/0', 'not-an-ip', '127.0.0.1/33']) expect(() => loadConfig({ ...base, TRUST_PROXY: value }), value).toThrow('TRUST_PROXY');
    expect(loadConfig(base).trustProxy).toBe(false);
    expect(loadConfig({ ...base, TRUST_PROXY: '127.0.0.1' }).trustProxy).toBe('127.0.0.1');
    expect(loadConfig({ ...base, TRUST_PROXY: '127.0.0.1, 10.0.0.0/8' }).trustProxy).toBe('127.0.0.1,10.0.0.0/8');
  });

  it('applies admin-edited runtime settings to CLI-style contexts', () => {
    db.prepare("INSERT OR REPLACE INTO settings(key,value_json,revision,updated_at) VALUES ('runtime',?,2,?)").run(JSON.stringify({ minFreeDiskPercent: 42, trashRetentionDays: 90 }), Date.now());
    const cliConfig = loadConfig({ APP_DATA_ROOT: directory, ADMIN_ORIGIN: origin, DOWNLOAD_ORIGIN: 'http://download.test' });
    const cliContext: AppContext = { db, config: cliConfig, auth: () => { throw new Error('not used'); }, audit: () => undefined };
    applyStoredSettings(cliContext);
    expect(cliContext.config.minFreeDiskPercent).toBe(42);
    expect(cliContext.config.trashRetentionDays).toBe(90);
    expect(config.minFreeDiskPercent).toBe(0);
  });

  it('locks only the offending IP after repeated failures and records the source IP in the audit log', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const denied = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { host, origin }, payload: { username: 'admin', password: 'wrong-password-123' }, remoteAddress: '10.0.0.9' });
      expect(denied.statusCode).toBe(401);
    }
    const locked = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { host, origin }, payload: { username: 'admin', password: 'safe-test-password' }, remoteAddress: '10.0.0.9' });
    expect(locked.statusCode).toBe(429);
    const otherIp = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { host, origin }, payload: { username: 'admin', password: 'safe-test-password' }, remoteAddress: '10.0.0.10' });
    expect(otherIp.statusCode, otherIp.body).toBe(200);
    const audited = db.prepare("SELECT ip FROM audit_events WHERE action='auth.login' AND result='denied' ORDER BY id DESC LIMIT 1").get() as { ip: string | null };
    expect(audited.ip).toBe('10.0.0.9');
  });

  it('throttles session touch writes and rate-limits current-password re-verification', async () => {
    const admin = await login('admin', 'safe-test-password', '10.0.0.20');
    await app.inject({ url: '/api/v1/auth/me', headers: { host, cookie: admin.cookie } });
    const tokenHash = createHash('sha256').update(admin.cookie.slice(admin.cookie.indexOf('=') + 1)).digest('hex');
    db.prepare('UPDATE sessions SET last_seen_at=0 WHERE token_hash=?').run(tokenHash);
    const me = await app.inject({ url: '/api/v1/auth/me', headers: { host, cookie: admin.cookie } });
    expect(me.statusCode).toBe(200);
    expect((db.prepare('SELECT last_seen_at FROM sessions WHERE token_hash=?').get(tokenHash) as { last_seen_at: number }).last_seen_at).toBe(0);

    const user = await login('pw-user', 'pw-user-password-1', '10.0.0.21');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await app.inject({ method: 'PUT', url: '/api/v1/auth/password', headers: headers(user), payload: { currentPassword: 'wrong-current-password', newPassword: 'new-safe-password-1' } });
      expect(wrong.statusCode).toBe(403);
    }
    const limited = await app.inject({ method: 'PUT', url: '/api/v1/auth/password', headers: headers(user), payload: { currentPassword: 'pw-user-password-1', newPassword: 'new-safe-password-1' } });
    expect(limited.statusCode).toBe(429);
  });

  it('requeues a failed assembly job without re-uploading parts', async () => {
    const owner = await login('admin', 'safe-test-password', '10.0.0.30');
    const bytes = Buffer.from('retry assembly bytes');
    const sha256 = digest(bytes);
    const created = await app.inject({ method: 'POST', url: '/api/v1/uploads', headers: headers(owner), payload: { target: { kind: 'file', parentId: 'root', name: 'retry.bin' }, size: bytes.length, sha256 } });
    expect(created.statusCode, created.body).toBe(201);
    const upload = created.json().data as { id: string; partCount: number };
    expect(upload.partCount).toBe(1);
    const part = await app.inject({ method: 'PUT', url: `/api/v1/uploads/${upload.id}/parts/0`, headers: { ...headers(owner), 'content-type': 'application/octet-stream', 'content-length': String(bytes.length), 'x-part-sha256': sha256 }, payload: bytes });
    expect(part.statusCode, part.body).toBe(201);
    const failedJobId = randomUUID();
    db.prepare("UPDATE upload_sessions SET state='failed',updated_at=? WHERE id=?").run(Date.now(), upload.id);
    db.prepare("INSERT INTO jobs(id,type,state,idempotency_key,payload_json,error_code,created_at,updated_at) VALUES (?,'assemble','failed',?,?,'STORAGE_UNAVAILABLE',?,?)")
      .run(failedJobId, `assemble:${upload.id}`, JSON.stringify({ ownerId: adminId, authVersion: 1, uploadId: upload.id }), Date.now(), Date.now());
    const retried = await app.inject({ method: 'POST', url: `/api/v1/uploads/${upload.id}/complete`, headers: headers(owner) });
    expect(retried.statusCode, retried.body).toBe(202);
    expect(retried.json().data.jobId).toBe(failedJobId);
    let state = 'queued';
    for (let attempt = 0; attempt < 100 && state !== 'succeeded'; attempt += 1) {
      await sleep(20);
      state = (await app.inject({ url: `/api/v1/jobs/${failedJobId}`, headers: headers(owner) })).json().data.state as string;
    }
    expect(state).toBe('succeeded');
    expect((db.prepare('SELECT state FROM upload_sessions WHERE id=?').get(upload.id) as { state: string }).state).toBe('completed');
    expect(db.prepare('SELECT COUNT(*) AS count FROM upload_parts WHERE session_id=?').get(upload.id)).toEqual({ count: 0 });
  });

  it('retains failed-upload parts for a week and purges terminal upload sessions after retention', async () => {
    const now = Date.now(); const day = 86400000;
    const ids = { oldCompleted: randomUUID(), recentCompleted: randomUUID(), recentFailed: randomUUID(), oldFailed: randomUUID() };
    const insertSession = db.prepare(`INSERT INTO upload_sessions(id,owner_id,state,target_json,expected_size,chunk_size,part_count,reserved_bytes,created_at,updated_at,expires_at) VALUES (?,?,?,?,4,4,1,0,?,?,?)`);
    insertSession.run(ids.oldCompleted, adminId, 'completed', '{"kind":"file","parentId":"root","name":"old-completed"}', now - 40 * day, now - 40 * day, now - 30 * day);
    insertSession.run(ids.recentCompleted, adminId, 'completed', '{"kind":"file","parentId":"root","name":"recent-completed"}', now - 2 * day, now - 2 * day, now - day);
    insertSession.run(ids.recentFailed, adminId, 'failed', '{"kind":"file","parentId":"root","name":"recent-failed"}', now - 2 * day, now - 2 * day, now - day);
    insertSession.run(ids.oldFailed, adminId, 'failed', '{"kind":"file","parentId":"root","name":"old-failed"}', now - 40 * day, now - 40 * day, now - 30 * day);
    const insertPart = db.prepare('INSERT INTO upload_parts(session_id,part_index,size_bytes,sha256,storage_key,created_at) VALUES (?,0,4,?,?,?)');
    insertPart.run(ids.recentFailed, 'a'.repeat(64), `${ids.recentFailed}/0.part`, now);
    insertPart.run(ids.oldFailed, 'b'.repeat(64), `${ids.oldFailed}/0.part`, now);
    const ctx: AppContext = { db, config, auth: () => { throw new Error('not used'); }, audit: () => undefined };
    await runMaintenance(ctx);
    expect(db.prepare('SELECT id FROM upload_sessions WHERE id=?').get(ids.oldCompleted)).toBeUndefined();
    expect(db.prepare('SELECT id FROM upload_sessions WHERE id=?').get(ids.oldFailed)).toBeUndefined();
    expect(db.prepare('SELECT id FROM upload_sessions WHERE id=?').get(ids.recentCompleted)).toBeDefined();
    expect(db.prepare('SELECT id FROM upload_sessions WHERE id=?').get(ids.recentFailed)).toBeDefined();
    expect(db.prepare('SELECT COUNT(*) AS count FROM upload_parts WHERE session_id=?').get(ids.recentFailed)).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM upload_parts WHERE session_id=?').get(ids.oldFailed)).toEqual({ count: 0 });
  });
});

describe('public verification address ranges', () => {
  it('treats every textual form of an IPv6 private or reserved address as non-public', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1', 'ff02::1', '2001:db8::1',
      '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '0:0:0:0:0:ffff:0a00:1', '::7f00:1', 'not-an-ip']) {
      expect(privateAddress(address), address).toBe(true);
    }
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '0:0:0:0:0:ffff:0808:0808']) {
      expect(privateAddress(address), address).toBe(false);
    }
  });
});
