import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {FastifyInstance} from 'fastify';
import type Database from 'better-sqlite3';
import {loadConfig} from '../apps/api/src/config.js';
import {migrateDatabase,openDatabase,verifyDatabaseMigrations} from '../apps/api/src/db.js';
import {createUser} from '../apps/api/src/auth.js';
import {createApp} from '../apps/api/src/app.js';

describe('authentication and virtual files',()=>{
  let app:FastifyInstance;let db:Database.Database;let directory:string;let cookie:string;let csrf:string;let adminId:string;
  const host='drive.test';const origin='http://drive.test';
  const headers=()=>({host,origin,cookie,'x-csrf-token':csrf});
  beforeAll(async()=>{
    directory=await mkdtemp(path.join(tmpdir(),'cloud-drive-auth-'));
    const config=loadConfig({APP_DATA_ROOT:directory,ADMIN_ORIGIN:origin,DOWNLOAD_ORIGIN:'http://download.test',MIN_FREE_DISK_BYTES:'0',MIN_FREE_DISK_PERCENT:'0'});
    db=openDatabase(config);migrateDatabase(db);adminId=await createUser(db,'admin','safe-test-password');await createUser(db,'viewer','safe-view-password','viewer');
    app=await createApp({config,db,logger:false});
    const response=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{host,origin},payload:{username:'admin',password:'safe-test-password'}});
    expect(response.statusCode).toBe(200);cookie=response.cookies.map(item=>`${item.name}=${item.value}`).join('; ');csrf=response.json().data.csrfToken;
  });
  afterAll(async()=>{await app?.close();db?.close();if(directory&&path.dirname(directory)===tmpdir())await rm(directory,{recursive:true,force:true});});
  it('rejects absent credentials, untrusted Host and cross-site writes',async()=>{
    expect((await app.inject({url:'/api/v1/files',headers:{host}})).statusCode).toBe(401);
    expect((await app.inject({url:'/api/v1/files',headers:{host:'evil.test',cookie}})).statusCode).toBe(404);
    expect((await app.inject({method:'POST',url:'/api/v1/folders',headers:{...headers(),origin:'http://evil.test'},payload:{name:'denied',parentId:'root'}})).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url:'/api/v1/folders',headers:{host,cookie,origin},payload:{name:'denied',parentId:'root'}})).statusCode).toBe(403);
  });
  it('persists sessions and returns the same CSRF token without storing plaintext',async()=>{
    const me=await app.inject({url:'/api/v1/auth/me',headers:headers()});expect(me.json().data.csrfToken).toBe(csrf);
    const row=db.prepare('SELECT token_hash,csrf_hash FROM sessions WHERE user_id=?').get(adminId) as {token_hash:string;csrf_hash:string};
    expect(cookie.includes(row.token_hash)).toBe(false);expect(row.csrf_hash).not.toBe(csrf);
  });
  it('normalizes names, rejects unsafe names and handles optimistic revisions',async()=>{
    const create=await app.inject({method:'POST',url:'/api/v1/folders',headers:headers(),payload:{name:'Cafe\u0301',parentId:'root'}});expect(create.statusCode).toBe(201);const node=create.json().data;
    const duplicate=await app.inject({method:'POST',url:'/api/v1/folders',headers:headers(),payload:{name:'CAFÉ',parentId:'root'}});expect(duplicate.statusCode).toBe(409);expect(duplicate.json().error.code).toBe('NAME_CONFLICT');
    const unsafe=await app.inject({method:'POST',url:'/api/v1/folders',headers:headers(),payload:{name:'../escape',parentId:'root'}});expect(unsafe.statusCode).toBe(400);
    const update=await app.inject({method:'PATCH',url:`/api/v1/files/${node.id}`,headers:headers(),payload:{name:'资料',expectedRevision:node.revision}});expect(update.statusCode).toBe(200);
    expect((await app.inject({method:'PATCH',url:`/api/v1/files/${node.id}`,headers:headers(),payload:{name:'stale',expectedRevision:node.revision}})).statusCode).toBe(409);
  });
  it('prevents directory cycles and restores a complete trash group',async()=>{
    const folder=async(name:string,parentId='root')=>(await app.inject({method:'POST',url:'/api/v1/folders',headers:headers(),payload:{name,parentId}})).json().data as {id:string;revision:number};
    const parent=await folder('parent');const child=await folder('child',parent.id);
    expect((await app.inject({method:'PATCH',url:`/api/v1/files/${parent.id}`,headers:headers(),payload:{parentId:child.id,expectedRevision:parent.revision}})).statusCode).toBe(409);
    expect((await app.inject({method:'DELETE',url:`/api/v1/files/${parent.id}`,headers:headers(),payload:{expectedRevision:1}})).statusCode).toBe(200);
    expect((await app.inject({url:`/api/v1/files/${child.id}`,headers:headers()})).statusCode).toBe(404);
    expect((await app.inject({method:'POST',url:`/api/v1/trash/${parent.id}/restore`,headers:headers()})).statusCode).toBe(200);
    expect((await app.inject({url:`/api/v1/files/${child.id}`,headers:headers()})).statusCode).toBe(200);
  });
  it('protects the last administrator and invalidates stopped users immediately',async()=>{
    const denied=await app.inject({method:'PATCH',url:`/api/v1/users/${adminId}`,headers:headers(),payload:{disabled:true}});expect(denied.statusCode).toBe(409);
    const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{host,origin},payload:{username:'viewer',password:'safe-view-password'}});
    const viewCookie=login.cookies.map(item=>`${item.name}=${item.value}`).join('; ');const user=login.json().data.user;
    expect((await app.inject({method:'POST',url:'/api/v1/folders',headers:{host,origin,cookie:viewCookie,'x-csrf-token':login.json().data.csrfToken},payload:{name:'viewerWrite'}})).statusCode).toBe(403);
    expect((await app.inject({method:'PATCH',url:`/api/v1/users/${user.id}`,headers:headers(),payload:{disabled:true}})).statusCode).toBe(200);
    expect((await app.inject({url:'/api/v1/files',headers:{host,cookie:viewCookie}})).statusCode).toBe(401);
  });
  it('issues a once-visible scoped token and revokes it immediately',async()=>{
    const response=await app.inject({method:'POST',url:'/api/v1/tokens',headers:headers(),payload:{label:'publisher',scopes:['artifact:write'],prefixes:['general/win/']}});expect(response.statusCode).toBe(201);
    const {id,token}=response.json().data;const listing=await app.inject({url:'/api/v1/tokens',headers:headers()});expect(listing.body).not.toContain(token);
    expect((await app.inject({url:'/api/v1/files',headers:{host,authorization:`Bearer ${token}`}})).statusCode).toBe(403);
    expect((await app.inject({method:'DELETE',url:`/api/v1/tokens/${id}`,headers:headers()})).statusCode).toBe(204);
    expect((await app.inject({url:'/api/v1/capabilities',headers:{host,authorization:`Bearer ${token}`}})).statusCode).toBe(401);
  });
  it('queues large directory removal, locks writes and commits one trash group',async()=>{
    const parent=(await app.inject({method:'POST',url:'/api/v1/folders',headers:headers(),payload:{name:'bulk',parentId:'root'}})).json().data as {id:string};
    const insert=db.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,created_at,updated_at) VALUES (?,?,'folder',?,?,?,?)");
    db.transaction(()=>{for(let index=0;index<205;index++)insert.run(`bulk-${index}`,parent.id,`child${index}`,`child${index}`,Date.now(),Date.now());}).immediate();
    const response=await app.inject({method:'DELETE',url:`/api/v1/files/${parent.id}`,headers:headers(),payload:{expectedRevision:1}});expect(response.statusCode).toBe(202);
    expect((await app.inject({method:'POST',url:'/api/v1/folders',headers:headers(),payload:{name:'too-late',parentId:parent.id}})).statusCode).toBe(409);
    const jobId=response.json().data.jobId;let state='queued';
    for(let attempt=0;attempt<50&&state!=='succeeded';attempt++){await new Promise(resolve=>setTimeout(resolve,20));state=(await app.inject({url:`/api/v1/jobs/${jobId}`,headers:headers()})).json().data.state;}
    expect(state).toBe('succeeded');expect((db.prepare('SELECT COUNT(*) AS count FROM nodes WHERE trash_group=? AND deleted_at IS NOT NULL').get(parent.id) as {count:number}).count).toBe(206);
    expect((await app.inject({method:'POST',url:`/api/v1/trash/${parent.id}/restore`,headers:headers()})).statusCode).toBe(200);
  });
  it('rejects outdated settings and detects modified migration checksums',async()=>{
    const save=await app.inject({method:'PUT',url:'/api/v1/settings',headers:headers(),payload:{expectedRevision:1,values:{minFreeDiskPercent:1}}});expect(save.statusCode).toBe(200);
    expect((await app.inject({method:'PUT',url:'/api/v1/settings',headers:headers(),payload:{expectedRevision:1,values:{minFreeDiskPercent:2}}})).statusCode).toBe(409);
    verifyDatabaseMigrations(db);db.prepare("UPDATE schema_migrations SET sha256='bad' WHERE version='001_initial.sql'").run();expect(()=>verifyDatabaseMigrations(db)).toThrow('checksum');
  });
});
