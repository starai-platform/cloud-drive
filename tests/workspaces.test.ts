import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../packages/contracts/src/index.js';
import { createApp } from '../apps/api/src/app.js';
import { createUser } from '../apps/api/src/auth.js';
import { loadConfig } from '../apps/api/src/config.js';
import type { AppContext } from '../apps/api/src/context.js';
import { migrateDatabase, openDatabase, verifyDatabaseMigrations } from '../apps/api/src/db.js';
import { nodePath } from '../apps/api/src/files/shared.js';
import { createBackup, restoreBackup, verifyRestoredDirectory } from '../apps/api/src/operations/backup.js';
import { blobPath, blobKey } from '../apps/api/src/storage.js';

interface Session { cookie: string; csrf: string }
interface Folder { id: string; revision: number; workspaceId: string; name: string }
const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const host = 'drive.test'; const origin = 'http://drive.test';

describe('named team workspaces', () => {
  let directory: string; let db: Database.Database; let app: FastifyInstance; let ctx: AppContext;
  let admin: Session; let maintainer: Session; let viewer: Session;let legacyOwnerId:string;
  const legacyUploadId='11111111-1111-4111-8111-111111111111';
  const legacyBytes = Buffer.from('existing file before spaces migration\u0000');
  const headers = (session = admin): Record<string, string> => ({ host, origin, cookie: session.cookie, 'x-csrf-token': session.csrf });
  const createSpace = async (name: string, session = admin): Promise<Workspace> => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/workspaces', headers: headers(session), payload: { name } });
    expect(response.statusCode, response.body).toBe(201);
    return response.json().data as Workspace;
  };
  const createFolder = async (workspace: Workspace, name: string, parentId = workspace.rootId): Promise<Folder> => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/folders', headers: headers(), payload: { workspaceId: workspace.id, parentId, name } });
    expect(response.statusCode, response.body).toBe(201);
    return response.json().data as Folder;
  };
  const waitJob = async (id: string): Promise<Record<string, unknown>> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await app.inject({ url: `/api/v1/jobs/${id}`, headers: headers() });
      const job = response.json().data as { state: string; result: Record<string, unknown>; errorCode?: string };
      if (job.state === 'succeeded') return job.result;
      if (job.state === 'failed') throw new Error(`Job failed: ${job.errorCode}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Job timed out');
  };
  const upload = async (workspace: Workspace, name: string, bytes: Buffer, afterCreate?:()=>Promise<void>): Promise<Record<string, unknown>> => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/uploads', headers: headers(), payload: { target: { kind: 'file', workspaceId: workspace.id, name }, size: bytes.length, sha256: digest(bytes) } });
    expect(response.statusCode, response.body).toBe(201);
    const state = response.json().data as { id: string; chunkSize: number; target: { workspaceId: string; parentId: string } };
    expect(state.target).toMatchObject({ workspaceId: workspace.id, parentId: workspace.rootId });
    await afterCreate?.();
    for (let offset = 0; offset < bytes.length; offset += state.chunkSize) {
      const part = bytes.subarray(offset, offset + state.chunkSize);
      const sent = await app.inject({ method: 'PUT', url: `/api/v1/uploads/${state.id}/parts/${offset / state.chunkSize}`, headers: { ...headers(), 'content-type': 'application/octet-stream', 'content-length': String(part.length), 'x-part-sha256': digest(part) }, payload: part });
      expect(sent.statusCode, sent.body).toBe(201);
    }
    const complete = await app.inject({ method: 'POST', url: `/api/v1/uploads/${state.id}/complete`, headers: headers() });
    expect(complete.statusCode, complete.body).toBe(202);
    return waitJob(complete.json().data.jobId as string);
  };

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'cloud-drive-workspaces-'));
    const config = loadConfig({ NODE_ENV: 'test', APP_DATA_ROOT: directory, ADMIN_ORIGIN: origin, DOWNLOAD_ORIGIN: 'http://download.test', MIN_FREE_DISK_BYTES: '0', MIN_FREE_DISK_PERCENT: '0', UPLOAD_PART_BYTES: '4' });
    db = openDatabase(config);
    // Build a genuine pre-workspace database, then migrate it with existing IDs/bytes intact.
    db.exec('CREATE TABLE schema_migrations(version TEXT PRIMARY KEY,sha256 TEXT NOT NULL,applied_at INTEGER NOT NULL)');
    for (const name of ['001_initial.sql', '002_token_auth_version.sql']) {
      const sql = await readFile(resolve('database/migrations', name));
      db.exec(sql.toString('utf8'));
      db.prepare('INSERT INTO schema_migrations VALUES (?,?,?)').run(name, digest(sql), Date.now());
    }
    const legacyHash = digest(legacyBytes);
    const legacyPath = blobPath(directory, legacyHash);
    await mkdir(dirname(legacyPath), { recursive: true }); await writeFile(legacyPath, legacyBytes);
    db.prepare("INSERT INTO blobs(sha256,size_bytes,storage_key,created_at) VALUES (?,?,?,100)").run(legacyHash, legacyBytes.length, blobKey(legacyHash));
    db.exec("INSERT INTO nodes(id,parent_id,kind,name,name_key,created_at,updated_at) VALUES ('legacy-folder','root','folder','原有资料','原有资料',100,100)");
    db.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,blob_sha256,created_at,updated_at) VALUES ('legacy-file','legacy-folder','file','legacy.zip','legacy.zip',?,100,100)").run(legacyHash);
    legacyOwnerId=await createUser(db,'admin','workspace-admin-password');
    const legacyPart=Buffer.from('part');
    db.prepare("INSERT INTO upload_sessions(id,owner_id,state,target_json,expected_size,chunk_size,part_count,reserved_bytes,created_at,updated_at,expires_at) VALUES (?,?,'uploading',?,4,4,1,8,?,?,?)").run(legacyUploadId,legacyOwnerId,JSON.stringify({kind:'file',parentId:'legacy-folder',name:'pending.zip'}),Date.now(),Date.now(),Date.now()+86400000);
    db.prepare('INSERT INTO upload_parts(session_id,part_index,size_bytes,sha256,storage_key,created_at) VALUES (?,0,4,?,?,?)').run(legacyUploadId,digest(legacyPart),`${legacyUploadId}/0.part`,Date.now());
    await mkdir(join(directory,'uploads',legacyUploadId),{recursive:true});await writeFile(join(directory,'uploads',legacyUploadId,'0.part'),legacyPart);
    migrateDatabase(db);
    await createUser(db, 'maintainer', 'workspace-maintainer-password', 'maintainer');
    await createUser(db, 'viewer', 'workspace-viewer-password', 'viewer');
    ctx = { config, db, auth: () => { throw new Error('Use HTTP'); }, audit: () => undefined };
    app = await createApp({ config, db, logger: false, migrate: false });
    const login = async (username: string): Promise<Session> => {
      const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { host, origin }, payload: { username, password: `workspace-${username}-password` } });
      expect(response.statusCode, response.body).toBe(200);
      return { cookie: response.cookies.map(item => `${item.name}=${item.value}`).join('; '), csrf: response.json().data.csrfToken as string };
    };
    admin = await login('admin'); maintainer = await login('maintainer'); viewer = await login('viewer');
  });
  afterAll(async () => { await app?.close(); db?.close(); if (directory && dirname(directory) === tmpdir()) await rm(directory, { recursive: true, force: true }); });

  it('migrates existing root IDs, metadata and bytes into the default workspace without loss', async () => {
    verifyDatabaseMigrations(db);
    migrateDatabase(db);verifyDatabaseMigrations(db);
    expect((db.prepare("SELECT COUNT(*) AS count FROM workspaces WHERE id='default'").get() as {count:number}).count).toBe(1);
    expect(db.prepare("SELECT id FROM users WHERE username='admin'").get()).toEqual({id:legacyOwnerId});
    const pending=await app.inject({url:`/api/v1/uploads/${legacyUploadId}`,headers:headers()});expect(pending.statusCode).toBe(200);expect(pending.json().data).toMatchObject({id:legacyUploadId,state:'uploading',target:{parentId:'legacy-folder',name:'pending.zip'},receivedParts:[{index:0,size:4}]});
    const response = await app.inject({ url: '/api/v1/workspaces', headers: headers() });
    expect(response.json().data.items[0]).toMatchObject({ id: 'default', rootId: 'root', name: '默认空间' });
    expect(db.prepare("SELECT parent_id,workspace_id,name FROM nodes WHERE id='legacy-file'").get()).toEqual({ parent_id: 'legacy-folder', workspace_id: 'default', name: 'legacy.zip' });
    expect(await readFile(blobPath(directory, digest(legacyBytes)))).toEqual(legacyBytes);
    const listing = await app.inject({ url: '/api/v1/files', headers: headers() });
    expect(listing.json().data.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'legacy-folder', workspaceId: 'default' })]));
  });

  it('normalizes trimmed unique names and uses revisions for renaming', async () => {
    const space = await createSpace(' Cafe\u0301 ');
    expect(space.name).toBe('Café');
    expect((await app.inject({ method: 'POST', url: '/api/v1/workspaces', headers: headers(), payload: { name: 'CAFÉ' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/v1/workspaces', headers: headers(), payload: { name: '  ' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/v1/workspaces', headers: headers(), payload: { name: '../escape' } })).statusCode).toBe(400);
    const renamed = await app.inject({ method: 'PATCH', url: `/api/v1/workspaces/${space.id}`, headers: headers(), payload: { name: '  团队资料  ', expectedRevision: 1 } });
    expect(renamed.json().data).toMatchObject({ id: space.id, rootId: space.rootId, name: '团队资料', revision: 2 });
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/workspaces/${space.id}`, headers: headers(), payload: { name: 'stale', expectedRevision: 1 } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/workspaces/${space.id}`, headers: headers(), payload: { name: '默认空间', expectedRevision: 2 } })).statusCode).toBe(409);
  });

  it('isolates listings, searches, breadcrumbs and trash while rejecting cross-space moves/restores', async () => {
    const space = await createSpace('研发独立空间');
    const second = await createSpace('运营独立空间');
    const folder = await createFolder(space, '空间内搜索词');
    await createFolder(second, '空间内搜索词');
    const defaultList = await app.inject({ url: '/api/v1/files', headers: headers() });
    expect(defaultList.json().data.items.every((item: { workspaceId: string }) => item.workspaceId === 'default')).toBe(true);
    expect(defaultList.body).not.toContain(space.rootId);
    const scoped = await app.inject({ url: `/api/v1/files?workspaceId=${space.id}`, headers: headers() });
    expect(scoped.json().data.items.map((item: { id: string }) => item.id)).toEqual([folder.id]);
    expect(scoped.json().data.breadcrumbs).toEqual([{ id: space.rootId, name: space.name }]);
    const nested = await app.inject({ url: `/api/v1/files?workspaceId=${space.id}&parentId=${folder.id}`, headers: headers() });
    expect(nested.json().data.breadcrumbs).toEqual([{ id: space.rootId, name: space.name }, { id: folder.id, name: folder.name }]);
    expect(nodePath(ctx, folder.id)).toBe(folder.name);
    expect((await app.inject({ url: `/api/v1/files?parentId=${space.rootId}`, headers: headers() })).statusCode).toBe(409);
    expect((await app.inject({ url: `/api/v1/files/search?q=${encodeURIComponent(folder.name)}`, headers: headers() })).json().data.items).toEqual([]);
    expect((await app.inject({ url: `/api/v1/files/search?workspaceId=${space.id}&q=${encodeURIComponent(folder.name)}`, headers: headers() })).json().data.items).toHaveLength(1);
    expect((await app.inject({ url: `/api/v1/files/search?workspaceId=${space.id}&q=${encodeURIComponent(space.name)}`, headers: headers() })).json().data.items).toEqual([]);
    const move = await app.inject({ method: 'PATCH', url: `/api/v1/files/${folder.id}`, headers: headers(), payload: { parentId: second.rootId, expectedRevision: 1 } });
    expect(move.statusCode).toBe(409); expect(move.json().error.code).toBe('CROSS_WORKSPACE_MOVE');
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/files/${folder.id}`, headers: headers(), payload: { expectedRevision: 1 } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/v1/trash', headers: headers() })).json().data.items).toEqual([]);
    expect((await app.inject({ url: `/api/v1/trash?workspaceId=${space.id}`, headers: headers() })).json().data.items.map((item: { id: string }) => item.id)).toEqual([folder.id]);
    const crossRestore = await app.inject({ method: 'POST', url: `/api/v1/trash/${folder.id}/restore`, headers: headers(), payload: { parentId: second.rootId } });
    expect(crossRestore.statusCode).toBe(409); expect(crossRestore.json().error.code).toBe('CROSS_WORKSPACE_MOVE');
    expect((await app.inject({ method: 'POST', url: `/api/v1/trash/${folder.id}/restore`, headers: headers(), payload: { workspaceId: space.id } })).statusCode).toBe(200);
  });

  it('protects every workspace root and rejects API and SQL attempts to rebind the tree', async () => {
    const space = await createSpace('根目录保护');
    for (const rootId of ['root', space.rootId]) {
      expect((await app.inject({ method: 'PATCH', url: `/api/v1/files/${rootId}`, headers: headers(), payload: { name: 'mutated', expectedRevision: 1 } })).statusCode).toBe(409);
      expect((await app.inject({ method: 'DELETE', url: `/api/v1/files/${rootId}`, headers: headers(), payload: { expectedRevision: 1 } })).statusCode).toBe(409);
      expect(() => db.prepare('DELETE FROM nodes WHERE id=?').run(rootId)).toThrow();
    }
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/workspaces/${space.id}`, headers: headers(), payload: { name: 'malicious', rootId: 'root', expectedRevision: 1 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/v1/workspaces', headers: headers(), payload: { name: 'malicious', rootId: 'root' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/v1/folders', headers: headers(), payload: { workspaceId: space.id, parentId: 'root', name: 'wrong-space' } })).statusCode).toBe(409);
    const folder = await createFolder(space, '不可跨根');
    expect(() => db.prepare("UPDATE nodes SET parent_id='root' WHERE id=?").run(folder.id)).toThrow('same workspace');
    expect(() => db.prepare("UPDATE nodes SET workspace_id='default' WHERE id=?").run(folder.id)).toThrow('immutable');
    expect(() => db.prepare("UPDATE workspaces SET root_id='legacy-folder' WHERE id=?").run(space.id)).toThrow('immutable');
  });

  it('allows viewer reads, limits creation/rename to writers and confines historical file tokens to default', async () => {
    expect((await app.inject({ url: '/api/v1/workspaces', headers: { host } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/v1/workspaces', headers: headers(viewer) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/v1/workspaces', headers: headers(viewer), payload: { name: 'viewer-write' } })).statusCode).toBe(403);
    const space = await createSpace('维护者空间', maintainer);
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/workspaces/${space.id}`, headers: headers(viewer), payload: { name: 'viewer-change', expectedRevision: 1 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/workspaces/${space.id}`, headers: headers(maintainer), payload: { name: '维护者改名', expectedRevision: 1 } })).statusCode).toBe(200);
    const edition=await createFolder(space,'general');const shared=await createFolder(space,'win',edition.id);
    const tokenResponse = await app.inject({ method: 'POST', url: '/api/v1/tokens', headers: headers(), payload: { label: 'old-file-scope', scopes: ['file:read', 'file:write'], prefixes: ['general/win/'] } });
    expect(tokenResponse.statusCode, tokenResponse.body).toBe(201);
    const tokenHeaders = { host, authorization: `Bearer ${tokenResponse.json().data.token}` };
    expect((await app.inject({ url: `/api/v1/files?workspaceId=${space.id}`, headers: tokenHeaders })).statusCode).toBe(403);
    expect((await app.inject({ url: `/api/v1/files/${shared.id}`, headers: tokenHeaders })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/v1/workspaces', headers: tokenHeaders })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/v1/uploads', headers: tokenHeaders, payload: { target: { kind: 'file', parentId: shared.id, name: 'forbidden.zip' }, size: 0 } })).statusCode).toBe(403);
  });

  it('persists upload destination across space renames and backs up/restores every workspace', async () => {
    const space = await createSpace('上传空间');
    const bytes = Buffer.from('workspace bytes\u0000\u0001');
    const receipt = await upload(space, '独立文件.zip', bytes,async()=>{
      const rename=await app.inject({method:'PATCH',url:`/api/v1/workspaces/${space.id}`,headers:headers(),payload:{name:'上传空间改名',expectedRevision:1}});expect(rename.statusCode).toBe(200);
    });
    expect(receipt).toMatchObject({ workspaceId: space.id, size: bytes.length, sha256: digest(bytes) });
    expect(db.prepare('SELECT workspace_id,parent_id FROM nodes WHERE id=?').get(receipt.nodeId)).toEqual({ workspace_id: space.id, parent_id: space.rootId });
    expect(await readFile(blobPath(directory, digest(bytes)))).toEqual(bytes);
    expect((await app.inject({ url: '/api/v1/files/search?q=' + encodeURIComponent('独立文件'), headers: headers() })).json().data.items).toEqual([]);
    const backup = await createBackup(ctx);
    const restoredPath = join(directory, 'independent-restore');
    await restoreBackup(backup.path, restoredPath);
    expect(await verifyRestoredDirectory(restoredPath)).toMatchObject({ blobs: 2 });
    const restored = new Database(join(restoredPath, 'metadata/cloud-drive.db'), { readonly: true });
    try {
      expect(restored.prepare('SELECT name,root_id FROM workspaces WHERE id=?').get(space.id)).toEqual({ name: '上传空间改名', root_id: space.rootId });
      expect(restored.prepare('SELECT workspace_id FROM nodes WHERE id=?').get(receipt.nodeId)).toEqual({ workspace_id: space.id });
      expect(restored.pragma('foreign_key_check')).toEqual([]);
    } finally { restored.close(); }
  });

  it('recovers the exact bulk-trash revision after a crash and rejects a later deletion round',async()=>{
    const space=await createSpace('删除重启恢复空间');const folder=await createFolder(space,'待删除');await createFolder(space,'子目录',folder.id);
    const jobId=randomUUID();const now=Date.now();
    db.transaction(()=>{
      db.prepare(`UPDATE nodes SET deleted_at=?,trash_group=?,revision=revision+1,updated_at=? WHERE id IN
        (WITH RECURSIVE children AS (SELECT id FROM nodes WHERE id=? UNION ALL SELECT n.id FROM nodes n JOIN children c ON n.parent_id=c.id) SELECT id FROM children)`).run(now,folder.id,now,folder.id);
      db.prepare("INSERT INTO jobs(id,type,state,idempotency_key,payload_json,lease_until,created_at,updated_at) VALUES (?,'bulk-file-operation','running',?,?,?,?,?)")
        .run(jobId,`trash:${folder.id}:1`,JSON.stringify({ownerId:legacyOwnerId,authVersion:1,nodeId:folder.id,expectedRevision:1,operation:'trash'}),now-1,now-1000,now-1000);
    }).immediate();
    expect(await waitJob(jobId)).toEqual({id:folder.id,count:2});
    expect(db.prepare('SELECT revision,trash_group FROM nodes WHERE id=?').get(folder.id)).toEqual({revision:2,trash_group:folder.id});
    expect((await app.inject({method:'POST',url:`/api/v1/trash/${folder.id}/restore`,headers:headers()})).statusCode).toBe(200);
    expect((await app.inject({method:'DELETE',url:`/api/v1/files/${folder.id}`,headers:headers(),payload:{expectedRevision:3}})).statusCode).toBe(200);
    db.prepare("UPDATE jobs SET state='queued',result_json=NULL,error_code=NULL,lease_until=NULL WHERE id=?").run(jobId);
    await expect(waitJob(jobId)).rejects.toThrow('REVISION_CONFLICT');
    expect(db.prepare('SELECT revision,trash_group FROM nodes WHERE id=?').get(folder.id)).toEqual({revision:4,trash_group:folder.id});
  });

  it('rolls back file deletion when persisting the bulk-job receipt fails',async()=>{
    const space=await createSpace('删除原子提交空间');const folder=await createFolder(space,'保持存活');
    const jobId=randomUUID();const now=Date.now();
    db.exec(`CREATE TRIGGER reject_bulk_receipt BEFORE UPDATE OF state ON jobs WHEN NEW.id='${jobId}' AND NEW.state='succeeded'
      BEGIN SELECT RAISE(ABORT,'fixture receipt failure'); END;`);
    try{
      db.prepare("INSERT INTO jobs(id,type,state,idempotency_key,payload_json,created_at,updated_at) VALUES (?,'bulk-file-operation','queued',?,?,?,?)")
        .run(jobId,`trash:${folder.id}:1`,JSON.stringify({ownerId:legacyOwnerId,authVersion:1,nodeId:folder.id,expectedRevision:1,operation:'trash'}),now,now);
      await expect(waitJob(jobId)).rejects.toThrow('Job failed');
      expect(db.prepare('SELECT revision,deleted_at,trash_group FROM nodes WHERE id=?').get(folder.id)).toEqual({revision:1,deleted_at:null,trash_group:null});
    }finally{db.exec('DROP TRIGGER reject_bulk_receipt');}
  });
});
