import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../packages/contracts/src/index.js';
import { loadConfig } from '../apps/api/src/config.js';
import { openDatabase, migrateDatabase, verifyDatabaseMigrations } from '../apps/api/src/db.js';
import { createUser } from '../apps/api/src/auth.js';
import { createApp } from '../apps/api/src/app.js';
import type { AppContext } from '../apps/api/src/context.js';
import { blobPath, blobKey } from '../apps/api/src/storage.js';
import { fileDownloadUrl } from '../apps/api/src/workspaces/policy.js';
import { getWorkspace } from '../apps/api/src/workspaces/shared.js';
import { createBackup, restoreBackup, verifyRestoredDirectory } from '../apps/api/src/operations/backup.js';
import { parseLogLine } from '../apps/api/src/operations/metrics.js';

interface Session {cookie:string;csrf:string;userId:string}
interface DownloadToken {id:string;token:string;url:string;expiresAt:string}
const adminHost='drive.test';const downloadHost='download.test';const origin='http://drive.test';
const hash=(value:Buffer|string):string=>createHash('sha256').update(value).digest('hex');

describe('workspace file visibility, friendly downloads and download credentials',()=>{
  let directory:string;let db:Database.Database;let app:FastifyInstance;let ctx:AppContext;
  let admin:Session;let viewer:Session;let editor:Session;
  const headers=(session=admin):Record<string,string>=>({host:adminHost,origin,cookie:session.cookie,'x-csrf-token':session.csrf});
  const space=async(name:string,extra:Record<string,unknown>={}):Promise<Workspace>=>{
    const response=await app.inject({method:'POST',url:'/api/v1/workspaces',headers:headers(),payload:{name,...extra}});expect(response.statusCode,response.body).toBe(201);return response.json().data as Workspace;
  };
  const patch=async(workspace:Workspace,extra:Record<string,unknown>):Promise<Workspace>=>{
    const response=await app.inject({method:'PATCH',url:`/api/v1/workspaces/${workspace.id}`,headers:headers(),payload:{expectedRevision:workspace.revision,...extra}});expect(response.statusCode,response.body).toBe(200);return response.json().data as Workspace;
  };
  const addFile=async(workspace:Workspace,name:string,bytes=Buffer.from('download-fixture\u0000\u0001'),parentId=workspace.rootId):Promise<{id:string;url:string;sha256:string}>=>{
    const digest=hash(bytes);const file=blobPath(directory,digest);await mkdir(dirname(file),{recursive:true});await writeFile(file,bytes);
    db.prepare("INSERT OR IGNORE INTO blobs(sha256,size_bytes,storage_key,state,created_at) VALUES (?,?,?,'ready',?)").run(digest,bytes.length,blobKey(digest),Date.now());
    const id=randomUUID();db.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,workspace_id,blob_sha256,created_by,created_at,updated_at) VALUES (?,?,'file',?,?,?,?,?,?,?)")
      .run(id,parentId,name.normalize('NFC'),name.normalize('NFC').toLowerCase(),workspace.id,digest,admin.userId,Date.now(),Date.now());
    return {id,url:fileDownloadUrl(ctx,getWorkspace(ctx,workspace.id),id),sha256:digest};
  };
  const token=async(workspace:Workspace,nodeId?:string,session=admin,extra:Record<string,unknown>={}):Promise<DownloadToken>=>{
    const response=await app.inject({method:'POST',url:`/api/v1/workspaces/${workspace.id}/download-tokens`,headers:headers(session),payload:{...(nodeId?{nodeId}:{}),...extra}});expect(response.statusCode,response.body).toBe(201);return response.json().data as DownloadToken;
  };
  const requestDownload=async(url:string,options:Partial<InjectOptions>={})=>app.inject({url:new URL(url).pathname+new URL(url).search,headers:{host:downloadHost},...options});

  beforeAll(async()=>{
    directory=await mkdtemp(join(tmpdir(),'cloud-drive-downloads-'));
    const config=loadConfig({NODE_ENV:'test',APP_DATA_ROOT:directory,ADMIN_ORIGIN:origin,DOWNLOAD_ORIGIN:'http://download.test',MIN_FREE_DISK_BYTES:'0',MIN_FREE_DISK_PERCENT:'0'});
    db=openDatabase(config);migrateDatabase(db);ctx={db,config,auth:()=>{throw new Error('Use HTTP');},audit:()=>undefined};
    await createUser(db,'admin','download-admin-password');await createUser(db,'viewer','download-viewer-password','viewer');await createUser(db,'editor','download-editor-password','maintainer');
    app=await createApp({config,db,logger:false});
    const login=async(username:string):Promise<Session>=>{const response=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{host:adminHost,origin},payload:{username,password:`download-${username}-password`}});expect(response.statusCode,response.body).toBe(200);return {cookie:response.cookies.map(item=>`${item.name}=${item.value}`).join('; '),csrf:response.json().data.csrfToken as string,userId:response.json().data.user.id as string};};
    admin=await login('admin');viewer=await login('viewer');editor=await login('editor');
  });
  afterAll(async()=>{await app?.close();db?.close();if(directory&&dirname(directory)===tmpdir())await rm(directory,{recursive:true,force:true});});

  it('migrates existing 003 spaces privately without changing file bytes or IDs',async()=>{
    const oldRoot=await mkdtemp(join(directory,'old-003-'));const oldConfig={...ctx.config,dataRoot:oldRoot,sqlitePath:join(oldRoot,'metadata/cloud-drive.db')};const old=openDatabase(oldConfig);
    try{
      old.exec('CREATE TABLE schema_migrations(version TEXT PRIMARY KEY,sha256 TEXT NOT NULL,applied_at INTEGER NOT NULL)');
      for(const name of ['001_initial.sql','002_token_auth_version.sql','003_workspaces.sql']){const sql=await readFile(resolve('database/migrations',name));old.exec(sql.toString('utf8'));old.prepare('INSERT INTO schema_migrations VALUES (?,?,?)').run(name,hash(sql),Date.now());}
      const bytes=Buffer.from('existing immutable file');const sha256=hash(bytes);await mkdir(dirname(blobPath(oldRoot,sha256)),{recursive:true});await writeFile(blobPath(oldRoot,sha256),bytes);
      old.prepare('INSERT INTO blobs(sha256,size_bytes,storage_key,created_at) VALUES (?,?,?,1)').run(sha256,bytes.length,blobKey(sha256));old.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,blob_sha256,created_at,updated_at) VALUES ('old-file','root','file','original.zip','original.zip',?,1,1)").run(sha256);
      const oldBackup=await createBackup({...ctx,db:old,config:oldConfig});const oldRestore=join(oldRoot,'restored-003');await restoreBackup(oldBackup.path,oldRestore);expect(await verifyRestoredDirectory(oldRestore)).toMatchObject({blobs:1});
      migrateDatabase(old);migrateDatabase(old);verifyDatabaseMigrations(old);
      expect(old.prepare("SELECT visibility,slug,download_rate_limit,blocked_ips_json,policy_version FROM workspaces WHERE id='default'").get()).toEqual({visibility:'private',slug:'default',download_rate_limit:0,blocked_ips_json:'[]',policy_version:1});
      expect(old.prepare("SELECT id,blob_sha256 FROM nodes WHERE id='old-file'").get()).toEqual({id:'old-file',blob_sha256:sha256});expect(await readFile(blobPath(oldRoot,sha256))).toEqual(bytes);
    }finally{old.close();}
  });

  it('defaults private, generates stable unique readable slugs and validates policy revisions',async()=>{
    const workspace=await space('下载资料 空间');expect(workspace).toMatchObject({visibility:'private',slug:'下载资料-空间',downloadRateLimit:0,blockedIps:[]});
    const renamed=await patch(workspace,{name:'改名不改URL'});expect(renamed.slug).toBe(workspace.slug);
    const conflict=await app.inject({method:'POST',url:'/api/v1/workspaces',headers:headers(),payload:{name:'另一个空间',slug:workspace.slug}});expect(conflict.statusCode).toBe(409);
    const sameGenerated=await space('下载资料-空间');expect(sameGenerated.slug).toBe(`${workspace.slug}-2`);
    for(const payload of [{slug:'../bad'},{slug:'a/b'},{slug:'%2F'},{downloadRateLimit:-1},{downloadRateLimit:0.5},{blockedIps:['192.0.2.1/33']},{blockedIps:['not-an-ip']},{blockedIps:['::/129']},{visibility:'secret'}]){
      expect((await app.inject({method:'PATCH',url:`/api/v1/workspaces/${renamed.id}`,headers:headers(),payload:{expectedRevision:renamed.revision,...payload}})).statusCode).toBe(400);
    }
    expect((await app.inject({method:'PATCH',url:`/api/v1/workspaces/${workspace.id}`,headers:headers(),payload:{expectedRevision:1,visibility:'public'}})).statusCode).toBe(409);
  });

  it('serves public canonical and legacy content anonymously as attachments and keeps metadata private',async()=>{
    const workspace=await space('public downloads',{visibility:'public',slug:'release-files'});const bytes=Buffer.from('<svg onload="not executed">');
    const folderResponse=await app.inject({method:'POST',url:'/api/v1/folders',headers:headers(),payload:{workspaceId:workspace.id,name:'中文目录'}});const folderId=folderResponse.json().data.id as string;
    const file=await addFile(workspace,'发布 文件.svg',bytes,folderId);
    expect(file.url).toBe('http://download.test/d/release-files/%E4%B8%AD%E6%96%87%E7%9B%AE%E5%BD%95/%E5%8F%91%E5%B8%83%20%E6%96%87%E4%BB%B6.svg');
    for(const method of ['GET','HEAD'] as const){const response=await requestDownload(file.url,{method});expect(response.statusCode,response.body).toBe(200);expect(response.headers['x-accel-redirect']).toBe(`/_blob/${blobKey(file.sha256)}`);expect(response.headers['x-accel-limit-rate']).toBe('0');expect(response.headers['cache-control']).toBe('private, no-store');expect(response.headers['content-disposition']).toContain('attachment;');}
    const old=await app.inject({url:`/api/v1/files/${file.id}/content`,headers:{host:adminHost}});expect(old.statusCode).toBe(200);expect(old.headers['x-accel-limit-rate']).toBe('0');
    expect((await app.inject({url:`/api/v1/files?workspaceId=${workspace.id}`,headers:{host:adminHost}})).statusCode).toBe(401);
    expect((await requestDownload(workspace.downloadBaseUrl+'/')).statusCode).toBe(404);
    const detail=await app.inject({url:`/api/v1/files/${file.id}`,headers:headers()});expect(detail.json().data).toMatchObject({downloadUrl:file.url,downloadRequiresToken:false});
    expect(parseLogLine(JSON.stringify({time:new Date().toISOString(),origin:downloadHost,path:new URL(file.url).pathname,method:'GET',status:206,body_bytes_sent:4,bytes_sent:104}),'download')).toMatchObject({objectKey:new URL(file.url).pathname.slice(1),bodyBytes:4,status:206});
  });

  it('requires a dedicated private credential for canonical paths, scoped by file and workspace without exposing token material',async()=>{
    const workspace=await space('private credentials');const other=await space('other private');const file=await addFile(workspace,'one.zip');const second=await addFile(workspace,'two.zip');const alien=await addFile(other,'one.zip');
    expect((await requestDownload(file.url)).statusCode).toBe(401);expect((await requestDownload(file.url,{headers:{host:downloadHost,cookie:admin.cookie}})).statusCode).toBe(401);
    expect((await requestDownload(workspace.downloadBaseUrl+'/does-not-exist.zip')).statusCode).toBe(401);
    expect((await app.inject({url:`/api/v1/files/${file.id}/content`,headers:headers()})).statusCode).toBe(200);
    const credential=await token(workspace,file.id,viewer);expect(Date.parse(credential.expiresAt)-Date.now()).toBeGreaterThan(86000000);
    expect((await requestDownload(credential.url)).statusCode).toBe(200);expect((await requestDownload(file.url,{method:'HEAD',headers:{host:downloadHost,authorization:`Bearer ${credential.token}`}})).statusCode).toBe(200);
    expect((await requestDownload(second.url+`?token=${credential.token}`)).statusCode).toBe(401);expect((await requestDownload(alien.url+`?token=${credential.token}`)).statusCode).toBe(401);
    const listing=await app.inject({url:`/api/v1/workspaces/${workspace.id}/download-tokens`,headers:headers()});expect(listing.body).not.toContain(credential.token);expect(listing.body).not.toContain(hash(credential.token));
    const stored=db.prepare('SELECT token_hash FROM workspace_download_tokens WHERE id=?').get(credential.id) as {token_hash:string};expect(stored.token_hash).toBe(hash(credential.token));
    const audit=JSON.stringify(db.prepare("SELECT details_json FROM audit_events WHERE action LIKE 'download-token.%'").all());expect(audit).not.toContain(credential.token);
    const response=await requestDownload(file.url+`?token=${credential.token}`,{headers:{host:downloadHost,authorization:`Bearer ${credential.token}`}});expect(response.statusCode).toBe(400);expect(response.body).not.toContain(credential.token);
    expect((await app.inject({method:'POST',url:`/api/v1/workspaces/${workspace.id}/download-tokens`,headers:headers(viewer),payload:{}})).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:`/api/v1/workspaces/${workspace.id}/download-tokens`,headers:headers(),payload:{nodeId:alien.id}})).statusCode).toBe(404);
    const whole=await token(workspace);expect(Date.parse(whole.expiresAt)-Date.now()).toBeGreaterThan(6.9*86400000);expect((await requestDownload(second.url+`?token=${whole.token}`)).statusCode).toBe(200);
    const ownList=await app.inject({url:`/api/v1/workspaces/${workspace.id}/download-tokens`,headers:headers(viewer)});expect(ownList.json().data.items.every((item:{ownerId:string})=>item.ownerId===viewer.userId)).toBe(true);
    expect((await app.inject({method:'DELETE',url:`/api/v1/workspaces/${workspace.id}/download-tokens/${whole.id}`,headers:headers(viewer)})).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:`/api/v1/workspaces/${workspace.id}/download-tokens`,headers:headers(),payload:{expiresInSeconds:2592001}})).statusCode).toBe(400);
  });

  it('revokes on visibility changes, explicit revocation, expiry and owner auth changes',async()=>{
    let workspace=await space('revoke visibility');const file=await addFile(workspace,'revoke.zip');const credential=await token(workspace,file.id);
    workspace=await patch(workspace,{visibility:'public'});expect((await requestDownload(file.url)).statusCode).toBe(200);workspace=await patch(workspace,{visibility:'private'});
    expect((await requestDownload(credential.url)).statusCode).toBe(401);expect(workspace.policyVersion).toBe(3);
    const revoked=await token(workspace,file.id);expect((await app.inject({method:'DELETE',url:`/api/v1/workspaces/${workspace.id}/download-tokens/${revoked.id}`,headers:headers()})).statusCode).toBe(204);expect((await requestDownload(revoked.url)).statusCode).toBe(401);
    const expired=await token(workspace,file.id);db.prepare('UPDATE workspace_download_tokens SET expires_at=created_at+1 WHERE id=?').run(expired.id);expect((await requestDownload(expired.url)).statusCode).toBe(401);
    const ownerToken=await token(workspace,file.id,editor);db.prepare('UPDATE users SET auth_version=auth_version+1 WHERE id=?').run(editor.userId);expect((await requestDownload(ownerToken.url)).statusCode).toBe(401);
  });

  it('enforces per-workspace IPv4/IPv6 CIDR, authenticated proxy status and identical policy on legacy URLs',async()=>{
    let workspace=await space('network policy',{visibility:'public'});const file=await addFile(workspace,'network.zip');workspace=await patch(workspace,{downloadRateLimit:65536,blockedIps:['192.0.2.0/24','2001:db8::/32']});
    expect((await requestDownload(file.url,{remoteAddress:'192.0.2.22'})).statusCode).toBe(403);expect((await requestDownload(file.url,{remoteAddress:'::ffff:192.0.2.22'})).statusCode).toBe(403);expect((await requestDownload(file.url,{remoteAddress:'2001:db8:1::22'})).statusCode).toBe(403);
    const allowed=await requestDownload(file.url,{remoteAddress:'198.51.100.7',headers:{host:downloadHost,'x-forwarded-for':'192.0.2.22','cf-connecting-ip':'192.0.2.22'}});expect(allowed.statusCode).toBe(200);expect(allowed.headers['x-accel-limit-rate']).toBe('65536');
    expect((await app.inject({url:`/api/v1/files/${file.id}/content`,remoteAddress:'192.0.2.22',headers:{host:adminHost}})).statusCode).toBe(403);
    const proxy=await requestDownload(file.url,{headers:{host:downloadHost,'x-cloud-drive-client-ip-status':'unverified-proxy'}});expect(proxy.statusCode).toBe(503);expect(proxy.json().error.code).toBe('CLIENT_IP_UNVERIFIED');
    workspace=await patch(workspace,{blockedIps:[],downloadRateLimit:0});const unblocked=await requestDownload(file.url,{headers:{host:downloadHost,'x-cloud-drive-client-ip-status':'unverified-proxy'}});expect(unblocked.statusCode).toBe(200);expect(unblocked.headers['x-accel-limit-rate']).toBe('0');
  });

  it('resolves encoded names once, rejects traversal/ambiguous encodings and isolates deduplicated bytes',async()=>{
    const workspace=await space('canonical edge',{visibility:'public'});const privateSpace=await space('dedup private');const file=await addFile(workspace,'report%20.txt');const dedup=await addFile(privateSpace,'report%20.txt');
    expect(file.sha256).toBe(dedup.sha256);expect((await requestDownload(file.url)).statusCode).toBe(200);expect((await requestDownload(dedup.url)).statusCode).toBe(401);
    for(const path of ['/d/'+workspace.slug+'/%2E%2E/secret','/d/'+workspace.slug+'/a%2Fb','/d/'+workspace.slug+'/a%5Cb','/d/'+workspace.slug+'/report%252fsecret','/d/'+workspace.slug+'//report%2520.txt']){
      const response=await app.inject({url:path,headers:{host:downloadHost}});expect([400,404]).toContain(response.statusCode);expect(response.headers['x-accel-redirect']).toBeUndefined();
    }
    const renamed=await patch(workspace,{slug:'new-canonical-edge'});expect((await requestDownload(file.url)).statusCode).toBe(404);expect((await requestDownload(fileDownloadUrl(ctx,getWorkspace(ctx,renamed.id),file.id))).statusCode).toBe(200);
    db.prepare('UPDATE nodes SET deleted_at=?,trash_group=id WHERE id=?').run(Date.now(),file.id);expect((await requestDownload(fileDownloadUrl(ctx,getWorkspace(ctx,renamed.id),file.id))).statusCode).toBe(404);
  });

  it('restores all bytes while revoking restored download credentials',async()=>{
    const workspace=await space('restore download policy');const file=await addFile(workspace,'restore.zip');const credential=await token(workspace,file.id);
    const backup=await createBackup(ctx);const target=join(directory,'restored-downloads');await restoreBackup(backup.path,target);expect(await verifyRestoredDirectory(target)).toHaveProperty('blobs');
    const restored=new Database(join(target,'metadata/cloud-drive.db'),{readonly:true});try{expect((restored.prepare('SELECT revoked_at FROM workspace_download_tokens WHERE id=?').get(credential.id) as {revoked_at:number|null}).revoked_at).not.toBeNull();expect(restored.prepare('SELECT visibility FROM workspaces WHERE id=?').get(workspace.id)).toEqual({visibility:'private'});}finally{restored.close();}
  });
});
