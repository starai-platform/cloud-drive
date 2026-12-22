import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, unlink, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase, migrateDatabase } from '../src/db.js';
import { createUser } from '../src/auth.js';
import { blobPath, commitExclusive, hashFile, initializeStorage, stagingPath } from '../src/storage.js';
import { cleanupExpiredUploads } from '../src/uploads.js';
import type { AppContext } from '../src/context.js';

const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const adminHost = 'drive.test';
const downloadHost = 'download.test';
describe('持久化上传与不可变制品协议', () => {
  let root: string;
  let app: FastifyInstance;
  let db: ReturnType<typeof openDatabase>;
  let config: ReturnType<typeof loadConfig>;
  let cookie = '';
  let csrf = '';
  const token = 'a'.repeat(43);
  const headers = (): Record<string, string> => ({ host: adminHost, origin: `https://${adminHost}`, cookie, 'x-csrf-token': csrf });
  const rawHeaders = (bytes: Buffer): Record<string, string> => ({ host: downloadHost, authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream', 'content-length': String(bytes.length), 'if-none-match': '*' });
  const createUpload = async (name: string, bytes: Buffer): Promise<string> => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/uploads', headers: headers(), payload: { target: { kind: 'file', parentId: 'root', name }, size: bytes.length, sha256: sha(bytes) } });
    expect(response.statusCode, response.body).toBe(201);
    return response.json().data.id as string;
  };
  const part = async (id: string, index: number, bytes: Buffer) => app.inject({ method: 'PUT', url: `/api/v1/uploads/${id}/parts/${index}`,
    headers: { ...headers(), 'content-type': 'application/octet-stream', 'content-length': String(bytes.length), 'x-part-sha256': sha(bytes) }, payload: bytes });
  const waitJob = async (id: string): Promise<{ state: string; result: { nodeId?: string; assetId?: string; sha256: string }; errorCode?: string }> => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await app.inject({ url: `/api/v1/jobs/${id}`, headers: headers() });
      const job = response.json().data;
      if (['succeeded', 'failed', 'cancelled'].includes(job.state)) return job;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('job timeout');
  };
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'cloud-drive-uploads-'));
    config = loadConfig({ NODE_ENV: 'test', APP_DATA_ROOT: root, ADMIN_ORIGIN: `https://${adminHost}`, DOWNLOAD_ORIGIN: `https://${downloadHost}`,
      COOKIE_SECURE: 'false', MIN_FREE_DISK_BYTES: '0', MIN_FREE_DISK_PERCENT: '0', UPLOAD_PART_BYTES: '4' });
    db = openDatabase(config); migrateDatabase(db);
    const owner = await createUser(db, 'tester', 'test-password-123');
    db.prepare('INSERT INTO api_tokens(id,token_hash,display_prefix,label,owner_id,scopes_json,prefixes_json,expires_at,created_at,owner_auth_version) VALUES (?,?,?,?,?,?,?,?,?,1)')
      .run('token-test', sha(token), 'aaaaaaaa', 'test', owner, JSON.stringify(['artifact:write', 'artifact:read']), JSON.stringify(['general/win/']), Date.now() + 600000, Date.now());
    app = await createApp({ config, db, logger: false });
    await app.ready();
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { host: adminHost, origin: `https://${adminHost}` }, payload: { username: 'tester', password: 'test-password-123' } });
    expect(login.statusCode, login.body).toBe(200);
    cookie = String(login.headers['set-cookie']).split(';')[0]!;
    csrf = login.json().data.csrfToken as string;
  });
  afterAll(async () => { await app?.close(); db?.close(); if (root) await rm(root, { recursive: true, force: true }); });

  test('分片真实落盘、同片幂等、冲突拒绝、合并及回执幂等', async () => {
    const bytes = Buffer.from('abcdefghij');
    const id = await createUpload('断点上传.zip', bytes);
    expect((await part(id, 0, bytes.subarray(0, 4))).statusCode).toBe(201);
    expect((await part(id, 0, bytes.subarray(0, 4))).statusCode).toBe(200);
    expect((await part(id, 0, Buffer.from('abcd').reverse())).statusCode).toBe(409);
    const missing = await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: headers() });
    expect(missing.statusCode).toBe(409);
    expect((await part(id, 1, bytes.subarray(4, 8))).statusCode).toBe(201);
    expect((await part(id, 2, bytes.subarray(8))).statusCode).toBe(201);
    const state = await app.inject({ url: `/api/v1/uploads/${id}`, headers: headers() });
    expect(state.json().data.receivedParts.map((entry: { index: number }) => entry.index)).toEqual([0, 1, 2]);
    const complete = await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: headers() });
    expect(complete.statusCode, complete.body).toBe(202);
    const result = await waitJob(complete.json().data.jobId);
    expect(result.state, result.errorCode).toBe('succeeded');
    expect(await readFile(blobPath(root, sha(bytes)))).toEqual(bytes);
    const retry = await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: headers() });
    expect(retry.json().data.nodeId).toBe(result.result.nodeId);
    const download = await app.inject({ url: `/api/v1/files/${result.result.nodeId}/content`, headers: headers() });
    expect(download.headers['x-accel-redirect']).toBe(`/_blob/${sha(bytes).slice(0, 2)}/${sha(bytes).slice(2, 4)}/${sha(bytes)}`);
    expect(download.headers['cache-control']).toBe('private, no-store');
  });
  test('列表只为显式绑定的在线制品返回公开URL，私有去重文件和退役内容不暴露公开地址', async () => {
    const bytes=Buffer.from('pub');const objectKey='general/win/ui-list-link.zip';
    const creation=await app.inject({method:'POST',url:'/api/v1/uploads',headers:headers(),payload:{target:{kind:'artifact',objectKey},size:bytes.length,sha256:sha(bytes)}});
    expect(creation.statusCode).toBe(201);const uploadId=creation.json().data.id;
    expect((await part(uploadId,0,bytes)).statusCode).toBe(201);
    const complete=await app.inject({method:'POST',url:`/api/v1/uploads/${uploadId}/complete`,headers:headers()});const job=await waitJob(complete.json().data.jobId);expect(job.state).toBe('succeeded');
    const node=(await app.inject({url:`/api/v1/files/${job.result.nodeId}`,headers:headers()})).json().data;
    expect(node.publicUrl).toBe(`${config.downloadOrigin}/${objectKey}`);
    const listing=(await app.inject({url:`/api/v1/files?parentId=${node.parentId}`,headers:headers()})).json().data;
    expect(listing.items.find((item:{id:string})=>item.id===node.id).publicUrl).toBe(node.publicUrl);
    const privateId=await createUpload('identical-private.txt',bytes);expect((await part(privateId,0,bytes)).statusCode).toBe(201);
    const privateComplete=await app.inject({method:'POST',url:`/api/v1/uploads/${privateId}/complete`,headers:headers()});const privateJob=await waitJob(privateComplete.json().data.jobId);
    expect((await app.inject({url:`/api/v1/files/${privateJob.result.nodeId}`,headers:headers()})).json().data.publicUrl).toBeNull();
    const retired=await app.inject({method:'POST',url:`/api/v1/artifacts/assets/${job.result.assetId}/retire`,headers:headers(),payload:{reason:'fixture retirement'}});expect(retired.statusCode).toBe(200);
    expect((await app.inject({url:`/api/v1/files/${node.id}`,headers:headers()})).json().data.publicUrl).toBeNull();
  });
  test('零字节普通文件无需分片即可完成', async () => {
    const id = await createUpload('empty.txt', Buffer.alloc(0));
    const response = await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: headers() });
    const job = await waitJob(response.json().data.jobId);
    expect(job.state).toBe('succeeded');
    expect((await hashFile(blobPath(root, sha('')))).size).toBe(0);
  });
  test('API重启后按持久化分片继续，重复complete只创建一个node', async () => {
    const bytes = Buffer.from('restart!');
    const id = await createUpload('restart.txt', bytes);
    expect((await part(id, 0, bytes.subarray(0, 4))).statusCode).toBe(201);
    await app.close();
    app = await createApp({ config, db, logger: false }); await app.ready();
    const resumed = await app.inject({ url: `/api/v1/uploads/${id}`, headers: headers() });
    expect(resumed.json().data.receivedParts).toHaveLength(1);
    expect((await part(id, 1, bytes.subarray(4))).statusCode).toBe(201);
    const [first, second] = await Promise.all([0, 1].map(() => app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: headers() })));
    expect(first!.json().data.jobId).toBe(second!.json().data.jobId);
    expect((await waitJob(first!.json().data.jobId)).state).toBe('succeeded');
    expect((db.prepare('SELECT COUNT(*) AS count FROM nodes WHERE name=?').get('restart.txt') as { count: number }).count).toBe(1);
  });
  test('上传创建幂等键持久化且拒绝改变请求内容', async () => {
    const payload = { target: { kind: 'file', parentId: 'root', name: 'idem.txt' }, size: 4 };
    const first = await app.inject({ method: 'POST', url: '/api/v1/uploads', headers: { ...headers(), 'idempotency-key': 'test-idem-1' }, payload });
    const second = await app.inject({ method: 'POST', url: '/api/v1/uploads', headers: { ...headers(), 'idempotency-key': 'test-idem-1' }, payload });
    expect(first.statusCode, first.body).toBe(201);
    expect(second.json().data.id).toBe(first.json().data.id);
    const changed = await app.inject({ method: 'POST', url: '/api/v1/uploads', headers: { ...headers(), 'idempotency-key': 'test-idem-1' }, payload: { ...payload, size: 5 } });
    expect(changed.statusCode).toBe(409);
  });
  test('过期任务租约在重启后回收并只发布一次', async () => {
    const bytes = Buffer.from('job!'); const id = await createUpload('lease.txt', bytes);
    await part(id, 0, bytes);
    const queued = await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: headers() });
    const jobId = queued.json().data.jobId as string;
    db.prepare("UPDATE jobs SET state='running',lease_until=? WHERE id=?").run(Date.now() - 1, jobId);
    await app.close(); app = await createApp({ config, db, logger: false }); await app.ready();
    const job = await waitJob(jobId);
    expect(job.state, job.errorCode).toBe('succeeded');
    expect((db.prepare('SELECT COUNT(*) AS count FROM nodes WHERE name=?').get('lease.txt') as { count: number }).count).toBe(1);
  });
  test('令牌不能借管理员owner读取其他令牌会话，改密版本立即阻止排队任务', async () => {
    const owner = await createUser(db, 'publisher', 'publisher-test-password', 'admin');
    const values = ['b'.repeat(43), 'c'.repeat(43)];
    for (const [index, value] of values.entries()) db.prepare('INSERT INTO api_tokens(id,token_hash,display_prefix,label,owner_id,scopes_json,prefixes_json,expires_at,created_at,owner_auth_version) VALUES (?,?,?,?,?,?,?,?,?,1)')
      .run(`isolated-token-${index}`, sha(value), value.slice(0, 8), 'test', owner, JSON.stringify(['artifact:write', 'artifact:read']), JSON.stringify(['general/win/']), Date.now() + 600000, Date.now());
    const bearer = (index: number): Record<string, string> => ({ host: adminHost, authorization: `Bearer ${values[index]}` });
    const bytes = Buffer.from('auth');
    const created = await app.inject({ method: 'POST', url: '/api/v1/uploads', headers: bearer(0), payload: { target: { kind: 'artifact', objectKey: 'general/win/revoked.zip' }, size: bytes.length, sha256: sha(bytes) } });
    expect(created.statusCode, created.body).toBe(201); const id = created.json().data.id as string;
    expect((await app.inject({ url: `/api/v1/uploads/${id}`, headers: bearer(1) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: `/api/v1/uploads/${id}/parts/0`, headers: { ...bearer(0), 'content-type': 'application/octet-stream', 'content-length': '4', 'x-part-sha256': sha(bytes) }, payload: bytes })).statusCode).toBe(201);
    const queued = await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: bearer(0) });
    db.prepare('UPDATE users SET auth_version=auth_version+1 WHERE id=?').run(owner);
    const job = await waitJob(queued.json().data.jobId);
    expect(job.state).toBe('failed'); expect(job.errorCode).toBe('FORBIDDEN');
    expect(db.prepare('SELECT id FROM public_assets WHERE object_key=?').get('general/win/revoked.zip')).toBeUndefined();
    expect((await app.inject({ url: `/api/v1/uploads/${id}`, headers: bearer(0) })).statusCode).toBe(401);
  });
  test('完整摘要不符使任务失败，原始文件不可见且释放预留', async () => {
    const id = await createUpload('bad-hash.txt', Buffer.from('good'));
    expect((await part(id, 0, Buffer.from('evil'))).statusCode).toBe(201);
    const complete = await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: headers() });
    const job = await waitJob(complete.json().data.jobId);
    expect(job.state).toBe('failed'); expect(job.errorCode).toBe('HASH_MISMATCH');
    expect(db.prepare('SELECT id FROM nodes WHERE name=?').get('bad-hash.txt')).toBeUndefined();
    expect((db.prepare('SELECT reserved_bytes FROM upload_sessions WHERE id=?').get(id) as { reserved_bytes: number }).reserved_bytes).toBe(0);
  });
  test('过期会话释放空间，24h旧staging真实清理且新staging保留', async () => {
    const id = await createUpload('expiry.txt', Buffer.from('data'));
    expect((await part(id, 0, Buffer.from('data'))).statusCode).toBe(201);
    db.prepare('UPDATE upload_sessions SET expires_at=? WHERE id=?').run(Date.now() - 1, id);
    const old = stagingPath(root); const recent = stagingPath(root);
    await writeFile(old, 'old'); await writeFile(recent, 'recent');
    const oldTime = new Date(Date.now() - 90000000); await utimes(old, oldTime, oldTime);
    const ctx: AppContext = { db, config, auth: () => { throw new Error('not used'); }, audit: () => undefined };
    const result = await cleanupExpiredUploads(ctx);
    expect(result.stagingFiles).toBe(1);
    await expect(readFile(old)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(recent, 'utf8')).toBe('recent'); await unlink(recent);
    await expect(readFile(join(root, 'uploads', id, '0.part'))).rejects.toMatchObject({ code: 'ENOENT' });
    const state = db.prepare('SELECT state,reserved_bytes FROM upload_sessions WHERE id=?').get(id);
    expect(state).toEqual({ state: 'expired', reserved_bytes: 0 });
    expect((await app.inject({ url: `/api/v1/uploads/${id}`, headers: headers() })).statusCode).toBe(410);
  });
  test('取消后不能继续提交，摘要错误不会产生文件引用', async () => {
    const id = await createUpload('cancel.txt', Buffer.from('data'));
    await app.inject({ method: 'DELETE', url: `/api/v1/uploads/${id}`, headers: headers() });
    expect((await part(id, 0, Buffer.from('data'))).statusCode).toBe(409);
    const response = await app.inject({ method: 'POST', url: `/api/v1/uploads/${id}/complete`, headers: headers() });
    expect(response.statusCode).toBe(409);
    expect(db.prepare('SELECT id FROM nodes WHERE name=?').get('cancel.txt')).toBeUndefined();
  });
  test('原始 PUT：条件、前缀、不可覆盖和下载内部重定向', async () => {
    const bytes = Buffer.from('raw-artifact-bytes');
    const missing = { ...rawHeaders(bytes) }; delete missing['if-none-match'];
    expect((await app.inject({ method: 'PUT', url: '/general/win/test.zip', headers: missing, payload: bytes })).statusCode).toBe(428);
    expect((await app.inject({ method: 'PUT', url: '/zhangyuge/win/test.zip', headers: rawHeaders(bytes), payload: bytes })).statusCode).toBe(403);
    const first = await app.inject({ method: 'PUT', url: '/general/win/test.zip', headers: rawHeaders(bytes), payload: bytes });
    expect(first.statusCode, first.body).toBe(201);
    const again = await app.inject({ method: 'PUT', url: '/general/win/test.zip', headers: rawHeaders(bytes), payload: bytes });
    expect(again.statusCode, again.body).toBe(412);
    const get = await app.inject({ url: '/general/win/test.zip', headers: { host: downloadHost } });
    expect(get.statusCode, get.body).toBe(200);
    expect(get.headers['x-accel-redirect']).toContain(sha(bytes));
    expect(get.headers['cache-control']).toContain('immutable');
    expect(await readFile(blobPath(root, sha(bytes)))).toEqual(bytes);
    expect((await app.inject({ url: '/general/win/test.zip?x=1', headers: { host: downloadHost } })).statusCode).toBe(400);
    expect((await app.inject({ url: '/general/win/test.zip', headers: { host: adminHost } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: '/general/win/test.zip', headers: { host: downloadHost } })).statusCode).toBe(405);
    expect((await app.inject({ url: '/_blob/aa/bb/test', headers: { host: downloadHost } })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/v1/missing', headers: { host: adminHost } })).statusCode).toBe(404);
  });
  test('两个并发原始PUT仅一个绑定成功', async () => {
    const bytes = Buffer.from('concurrent-raw-data');
    const responses = await Promise.all([0, 1].map(() => app.inject({ method: 'PUT', url: '/general/win/race.zip', headers: rawHeaders(bytes), payload: bytes })));
    expect(responses.map(response => response.statusCode).sort()).toEqual([201, 412]);
    expect((db.prepare('SELECT COUNT(*) AS count FROM public_assets WHERE object_key=?').get('general/win/race.zip') as { count: number }).count).toBe(1);
    expect(await readFile(blobPath(root, sha(bytes)))).toEqual(bytes);
  });
  test('流量标签只信任有效校验nonce，不接受自报或过期标签', async () => {
    const bytes = Buffer.from('traffic');
    expect((await app.inject({ method: 'PUT', url: '/general/win/traffic.zip', headers: rawHeaders(bytes), payload: bytes })).statusCode).toBe(201);
    const forged = await app.inject({ url: '/general/win/traffic.zip', headers: { host: downloadHost, 'x-cloud-drive-traffic-class': 'verification', 'x-cloud-drive-verification': 'z'.repeat(43) } });
    expect(forged.headers['x-cloud-drive-traffic-class']).toBeUndefined();
    const nonce = 'v'.repeat(43); const nonceKey = `verification:${sha(nonce)}`;
    db.prepare('INSERT INTO settings(key,value_json,updated_at) VALUES (?,?,?)').run(nonceKey, JSON.stringify({ expiresAt: Date.now() + 60000 }), Date.now());
    const marked = await app.inject({ url: '/general/win/traffic.zip', headers: { host: downloadHost, 'x-cloud-drive-verification': nonce } });
    expect(marked.headers['x-cloud-drive-traffic-class']).toBe('verification');
    db.prepare('UPDATE settings SET value_json=? WHERE key=?').run(JSON.stringify({ expiresAt: Date.now() - 1 }), nonceKey);
    const expired = await app.inject({ url: '/general/win/traffic.zip', headers: { host: downloadHost, 'x-cloud-drive-verification': nonce } });
    expect(expired.headers['x-cloud-drive-traffic-class']).toBeUndefined();
    db.prepare('DELETE FROM settings WHERE key=?').run(nonceKey);
    const batch = await app.inject({ method: 'POST', url: '/api/v1/artifacts/batches', headers: headers(), payload: { revision: 'traffic-test', target: { edition: 'general', platform: 'win' },
      items: [{ objectKey: 'general/win/traffic.zip', role: 'ui-full', size: bytes.length, sha256: sha(bytes) }] } });
    const origin = config.downloadOrigin; config.downloadOrigin = 'http://invalid.test';
    try {
      const queued = await app.inject({ method: 'POST', url: `/api/v1/artifacts/batches/${batch.json().data.id}/verify`, headers: headers(), payload: { mode: 'full' } });
      const job = await waitJob(queued.json().data.jobId); expect(job.state).toBe('failed');
      expect((db.prepare("SELECT COUNT(*) AS count FROM settings WHERE key LIKE 'verification:%'").get() as { count: number }).count).toBe(0);
    } finally { config.downloadOrigin = origin; }
  });
  test('制品引用保护、退役墓碑永久占用路径', async () => {
    const bytes = Buffer.from('raw-artifact-bytes');
    const batch = await app.inject({ method: 'POST', url: '/api/v1/artifacts/batches', headers: headers(), payload: {
      revision: 'r1', target: { edition: 'general', platform: 'win' }, items: [{ objectKey: 'general/win/test.zip', role: 'ui-full', size: bytes.length, sha256: sha(bytes), required: true }] } });
    expect(batch.statusCode, batch.body).toBe(201);
    const batchId = batch.json().data.id;
    const asset = db.prepare('SELECT id FROM public_assets WHERE object_key=?').get('general/win/test.zip') as { id: string };
    expect((await app.inject({ method: 'POST', url: `/api/v1/artifacts/assets/${asset.id}/retire`, headers: headers(), payload: { reason: 'test' } })).statusCode).toBe(409);
    const verify = await app.inject({ method: 'POST', url: `/api/v1/artifacts/batches/${batchId}/verify`, headers: headers(), payload: { mode: 'local' } });
    expect((await waitJob(verify.json().data.jobId)).state).toBe('succeeded');
    const local = await app.inject({ url: `/api/v1/artifacts/batches/${batchId}`, headers: headers() });
    expect(local.json().data.state).toBe('draft');
    await app.inject({ method: 'PUT', url: `/api/v1/artifacts/batches/${batchId}/protection`, headers: headers(), payload: { protected: false, reason: 'test' } });
    expect((await app.inject({ method: 'POST', url: `/api/v1/artifacts/assets/${asset.id}/retire`, headers: headers(), payload: { reason: 'test' } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/general/win/test.zip', headers: { host: downloadHost } })).statusCode).toBe(410);
    expect((await app.inject({ method: 'PUT', url: '/general/win/test.zip', headers: rawHeaders(bytes), payload: bytes })).statusCode).toBe(412);
  });
  test('独占提交对已有不同 bytes 的内容地址拒绝覆盖', async () => {
    await initializeStorage(root);
    const path = stagingPath(root);
    await writeFile(path, 'first', { flag: 'wx' });
    const digest = await hashFile(path);
    await commitExclusive(root, path, digest);
    await unlink(path);
    await writeFile(blobPath(root, digest.sha256), 'wrong');
    const other = stagingPath(root);
    await writeFile(other, 'first', { flag: 'wx' });
    await expect(commitExclusive(root, other, digest)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    expect(await readFile(blobPath(root, digest.sha256), 'utf8')).toBe('wrong');
    await unlink(other);
  });
});
