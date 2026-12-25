import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {spawn,execFileSync,type ChildProcess} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createServer,request as httpRequest} from 'node:http';
import type {FastifyInstance} from 'fastify';
import type Database from 'better-sqlite3';
import {loadConfig} from '../../apps/api/src/config.js';
import {openDatabase,migrateDatabase} from '../../apps/api/src/db.js';
import {createUser} from '../../apps/api/src/auth.js';
import {createApp} from '../../apps/api/src/app.js';
import {collectLogs,parseLogLine} from '../../apps/api/src/operations/metrics.js';
import type {AppContext} from '../../apps/api/src/context.js';
import type {Workspace} from '../../packages/contracts/src/index.js';
import {blobPath,blobKey} from '../../apps/api/src/storage.js';

const freePort=async():Promise<number>=>{
  const server=createServer();await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();if(!address||typeof address==='string')throw new Error('No port');
  await new Promise<void>(resolve=>server.close(()=>resolve()));return address.port;
};
describe.each([false,true])('real Nginx download protocol (same origin: %s)',sameOrigin=>{
  let app:FastifyInstance;let db:Database.Database;let directory:string;let nginx:ChildProcess;let base:string;let cookie:string;let csrf:string;let token:string;let port:number;
  let config:ReturnType<typeof loadConfig>;
  let disappearAfterAuthorization:string|undefined;
  const fixture=Buffer.from(Array.from({length:8193},(_,index)=>index%251));
  const key='/general/win/nginx-fixture.zip';
  const nginxBin=process.env.NGINX_BIN??(process.platform==='win32'?path.resolve('.tools/nginx-1.30.9/nginx.exe'):'nginx');
  const request=(url:string,init:RequestInit={},download=false):Promise<Response>=>new Promise((resolve,reject)=>{
    const headers=Object.fromEntries(Object.entries({host:download&&!sameOrigin?'download.test':'drive.test',connection:'close',...(download?{}:{cookie,origin:'http://drive.test','x-csrf-token':csrf}),...init.headers}).filter((pair):pair is [string,string]=>typeof pair[1]==='string'));
    const body=typeof init.body==='string'?Buffer.from(init.body):init.body instanceof Uint8Array?Buffer.from(init.body):undefined;
    if(body)headers['content-length']=String(body.length);
    const req=httpRequest(`${base}${url}`,{method:init.method??'GET',headers,agent:false},res=>{
      const chunks:Buffer[]=[];res.on('data',chunk=>chunks.push(Buffer.from(chunk)));res.on('error',reject);res.on('end',()=>{
        const responseHeaders=new Headers();for(const [name,value] of Object.entries(res.headers))if(value!==undefined)responseHeaders.set(name,Array.isArray(value)?value.join(', '):value);
        resolve(new Response(init.method==='HEAD'||[204,304].includes(res.statusCode??0)?null:Buffer.concat(chunks),{status:res.statusCode??500,headers:responseHeaders}));
      });
    });req.on('error',reject);req.end(body);
  });
  beforeAll(async()=>{
    if(process.platform==='win32'&&!existsSync(nginxBin))throw new Error('Set NGINX_BIN to a real Nginx binary; see docs/12-implementation.md');
    const temporaryRoot=process.platform==='win32'?path.resolve('.tools'):tmpdir();
    await mkdir(temporaryRoot,{recursive:true});directory=await mkdtemp(path.join(temporaryRoot,'cloud-drive-http-'));await mkdir(path.join(directory,'logs'));await mkdir(path.join(directory,'temp'));await mkdir(path.join(directory,'data'));
    port=await freePort();base=`http://127.0.0.1:${port}`;
    config=loadConfig({APP_DATA_ROOT:path.join(directory,'data'),ADMIN_ORIGIN:'http://drive.test',DOWNLOAD_ORIGIN:sameOrigin?'http://drive.test':'http://download.test',TRUST_PROXY:'127.0.0.1',MIN_FREE_DISK_BYTES:'0',MIN_FREE_DISK_PERCENT:'0',LOG_SOURCE_DOWNLOAD:path.join(directory,'logs/download.access.log'),LOG_SOURCE_ADMIN:path.join(directory,'logs/admin.access.log')});
    db=openDatabase(config);migrateDatabase(db);await createUser(db,'httpadmin','real-http-password');app=await createApp({config,db,logger:false});
    app.addHook('onSend',async(_request,reply,payload)=>{
      if(disappearAfterAuthorization&&reply.getHeader('x-accel-redirect')===`/_blob/${blobKey(disappearAfterAuthorization)}`){
        const digest=disappearAfterAuthorization;disappearAfterAuthorization=undefined;await rm(blobPath(config.dataRoot,digest));
      }
      return payload;
    });
    await app.listen({host:'127.0.0.1',port:0});const address=app.server.address();if(!address||typeof address==='string')throw new Error('API port unavailable');
    const slash=(value:string):string=>value.replaceAll('\\','/');
    let blob=await readFile('deploy/nginx/blob-internal.inc','utf8');blob=blob.replace('/www/cloud-drive-data/blobs/',`${slash(path.join(directory,'data/blobs'))}/`);
    if(process.platform==='win32')blob=blob.replace('disable_symlinks on;','# Windows lacks openat; production Ubuntu must test disable_symlinks.');
    const logs=await readFile('deploy/nginx/http-context.conf','utf8');
    const proxy=await readFile('deploy/nginx/proxy-common.inc','utf8');
    const server=async(host:string,download:boolean):Promise<string>=>{
      const template=await readFile(`deploy/nginx/${sameOrigin?'same-origin':download?'download':'admin'}.server.inc`,'utf8');
      const combined=template.replace('include /www/wwwroot/cloud-drive/deploy/nginx/admin.server.inc;',await readFile('deploy/nginx/admin.server.inc','utf8'));
      const body=combined.replace('include /www/wwwroot/cloud-drive/deploy/nginx/blob-internal.inc;',blob)
        .replaceAll('include /www/wwwroot/cloud-drive/deploy/nginx/proxy-common.inc;',proxy)
        .replaceAll('error_log /dev/null;',process.platform==='win32'?'error_log nul;':'error_log /dev/null;')
        .replaceAll('http://127.0.0.1:7310',`http://127.0.0.1:${address.port}`)
        .replaceAll('/www/wwwlogs/cloud-drive/',`${slash(path.join(directory,'logs'))}/`)
        .replace('/www/wwwroot/cloud-drive/apps/web/dist',slash(path.resolve('apps/web/dist')));
      return `server { listen 127.0.0.1:${port}; server_name ${host}; ${body} }`;
    };
    const conf=`worker_processes 1; daemon off; master_process off; pid logs/nginx.pid; error_log logs/error.log info;
      events { worker_connections 128; } http { ${process.env.NGINX_TEST_HTTP_CONFIG ?? ''} ${logs} set_real_ip_from 127.0.0.1; real_ip_header X-CD-Test-RealIP; real_ip_recursive on; gzip off; server { listen 127.0.0.1:${port} default_server; server_name _; return 404; } ${await server('drive.test',false)} ${sameOrigin?'':await server('download.test',true)} }`;
    await writeFile(path.join(directory,'nginx.conf'),conf);
    execFileSync(nginxBin,['-t','-p',`${slash(directory)}/`,'-c','nginx.conf'],{cwd:directory,windowsHide:true,stdio:'pipe'});
    nginx=spawn(nginxBin,['-p',`${slash(directory)}/`,'-c','nginx.conf'],{cwd:directory,windowsHide:true,stdio:'ignore'});
    for(let attempt=0;attempt<100;attempt++){
      const live=await request('/api/v1/health/live').catch(()=>null);if(live?.ok)break;
      if(nginx.exitCode!==null)throw new Error(await readFile(path.join(directory,'logs/error.log'),'utf8'));
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    const login=await request('/api/v1/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'httpadmin',password:'real-http-password'})});expect(login.status).toBe(200);
    cookie=login.headers.get('set-cookie')!.split(';')[0]!;csrf=(await login.json()).data.csrfToken;
    const issue=await request('/api/v1/tokens',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({label:'HTTP publisher',scopes:['artifact:write'],prefixes:['general/win/']})});expect(issue.status).toBe(201);token=(await issue.json()).data.token;
  });
  afterAll(async()=>{
    if(nginx&&directory){try{execFileSync(nginxBin,['-s','quit','-p',`${directory.replaceAll('\\','/')}/`,'-c','nginx.conf'],{cwd:directory,windowsHide:true,stdio:'ignore'});}catch{nginx.kill();}await Promise.race([new Promise(resolve=>nginx.exitCode!==null?resolve(undefined):nginx.once('exit',resolve)),new Promise(resolve=>setTimeout(resolve,3000))]);nginx.kill();}
    await app?.close();db?.close();if(directory&&[tmpdir(),path.resolve('.tools')].includes(path.dirname(directory)))await rm(directory,{recursive:true,force:true});
  });
  const createSpace=async(slug:string,visibility='public'):Promise<Workspace>=>{
    const response=await request('/api/v1/workspaces',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:slug,slug,visibility})});
    expect(response.status).toBe(201);return (await response.json()).data as Workspace;
  };
  const patchSpace=async(workspace:Workspace,values:Record<string,unknown>):Promise<Workspace>=>{
    const response=await request(`/api/v1/workspaces/${workspace.id}`,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({expectedRevision:workspace.revision,...values})});
    expect(response.status).toBe(200);return (await response.json()).data as Workspace;
  };
  const addFile=async(workspace:Workspace,name:string,bytes=fixture,parentId=workspace.rootId):Promise<{id:string;url:string;digest:string}>=>{
    const digest=createHash('sha256').update(bytes).digest('hex');const file=blobPath(config.dataRoot,digest);await mkdir(path.dirname(file),{recursive:true});await writeFile(file,bytes);
    db.prepare("INSERT OR IGNORE INTO blobs(sha256,size_bytes,storage_key,state,created_at) VALUES (?,?,?,'ready',?)").run(digest,bytes.length,blobKey(digest),Date.now());
    const id=randomUUID();db.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,workspace_id,blob_sha256,created_at,updated_at) VALUES (?,?,'file',?,?,?,?,?,?)").run(id,parentId,name,name.toLowerCase(),workspace.id,digest,Date.now(),Date.now());
    const response=await request(`/api/v1/files/${id}`);expect(response.status).toBe(200);return {id,url:new URL((await response.json()).data.downloadUrl).pathname,digest};
  };
  const issueDownload=async(workspace:Workspace,nodeId:string):Promise<{id:string;token:string;url:string}>=>{
    const response=await request(`/api/v1/workspaces/${workspace.id}/download-tokens`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({nodeId})});expect(response.status).toBe(201);const data=(await response.json()).data;const parsed=new URL(data.url);return {...data,url:parsed.pathname+parsed.search};
  };
  it('creates via original raw PUT and enforces conditions and immutable keys',async()=>{
    const upload=(body:Buffer,conditional=true)=>request(key,{method:'PUT',headers:{authorization:`Bearer ${token}`,'content-type':'application/octet-stream',...(conditional?{'if-none-match':'*'}:{})},body:new Uint8Array(body)},true);
    expect((await upload(fixture,false)).status).toBe(428);expect((await upload(fixture)).status).toBe(201);expect((await upload(Buffer.from('replacement'))).status).toBe(412);
    const get=await request(key,{},true);expect(get.status).toBe(200);expect(Buffer.from(await get.arrayBuffer())).toEqual(fixture);expect(get.headers.get('content-encoding')).toBeNull();expect(get.headers.get('location')).toBeNull();expect(get.headers.get('cache-control')).toContain('immutable');expect(get.headers.get('content-type')).toBe('application/octet-stream');expect(get.headers.get('content-disposition')).toContain('attachment;');expect(get.headers.get('x-content-type-options')).toBe('nosniff');
  });
  it('keeps management routes separate from public asset credentials and missing keys',async()=>{
    const page=await request('/files');expect(page.status).toBe(200);expect(await page.text()).toContain('<div id="app">');
    const listing=await request('/api/v1/files?parentId=root&workspaceId=default');expect(listing.status).toBe(200);expect(listing.headers.get('location')).toBeNull();expect((await listing.json()).data.items).toEqual([]);
    const slashListing=await request('/api/v1/files/?parentId=root&workspaceId=default');expect(slashListing.status).toBe(200);expect(slashListing.headers.get('location')).toBeNull();
    const missing=await request('/general/win/missing.zip',{},true);expect(missing.status).toBe(404);expect(missing.headers.get('content-type')).not.toContain('text/html');
    if(sameOrigin){
      expect((await request('/general/win/not-an-asset.txt',{},true)).status).toBe(404);
      const denied=await request('/general/win/cookie-only.zip',{method:'PUT',headers:{cookie,origin:'http://drive.test','x-csrf-token':csrf,'content-type':'application/octet-stream','if-none-match':'*'},body:new Uint8Array(fixture)},true);
      expect(denied.status).toBe(401);
      const download=await request(key,{headers:{cookie}},true);expect(download.status).toBe(200);expect(download.headers.get('set-cookie')).toBeNull();await download.arrayBuffer();
    }
  });
  it('returns HEAD, exact Range bytes, suffix and 416',async()=>{
    const head=await request(key,{method:'HEAD'},true);expect(head.status).toBe(200);expect(head.headers.get('content-length')).toBe(String(fixture.length));expect((await head.arrayBuffer()).byteLength).toBe(0);
    for(const [range,start,end] of [['bytes=0-0',0,0],['bytes=123-456',123,456],['bytes=8192-',8192,8192],['bytes=-17',8176,8192]] as const){
      const res=await request(key,{headers:{range}},true);expect(res.status).toBe(206);expect(res.headers.get('content-range')).toBe(`bytes ${start}-${end}/${fixture.length}`);expect(Buffer.from(await res.arrayBuffer())).toEqual(fixture.subarray(start,end+1));
    }
    const outside=await request(key,{headers:{range:'bytes=9000-'}},true);expect(outside.status).toBe(416);expect(outside.headers.get('content-range')).toBe(`bytes */${fixture.length}`);
  });
  it('supports conditional requests and max_ranges policy',async()=>{
    const get=await request(key,{},true);const etag=get.headers.get('etag')!;expect(etag).toBeTruthy();await get.arrayBuffer();
    const cached=await request(key,{headers:{'if-none-match':etag}},true);expect(cached.status).toBe(304);expect((await cached.arrayBuffer()).byteLength).toBe(0);
    const full=await request(key,{headers:{range:'bytes=0-0','if-range':'"not-matching"'}},true);expect(full.status).toBe(200);expect(Buffer.from(await full.arrayBuffer())).toEqual(fixture);
    const multi=await request(key,{headers:{range:'bytes=0-0,5-7'}},true);expect(multi.status).toBe(200);await multi.arrayBuffer();
  });
  it('downloads private uploaded bytes only after authentication and treats SVG as an attachment',async()=>{
    const bytes=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>private fixture</text></svg>');const sha256=createHash('sha256').update(bytes).digest('hex');
    const create=await request('/api/v1/uploads',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({target:{kind:'file',parentId:'root',name:'测试.svg'},size:bytes.length,sha256})});expect(create.status).toBe(201);const upload=(await create.json()).data;
    const part=await request(`/api/v1/uploads/${upload.id}/parts/0`,{method:'PUT',headers:{'content-type':'application/octet-stream','x-part-sha256':sha256},body:new Uint8Array(bytes)});expect(part.status).toBe(201);
    const complete=await request(`/api/v1/uploads/${upload.id}/complete`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});expect(complete.status).toBe(202);const jobId=(await complete.json()).data.jobId;let result:{state:string;result?:{nodeId:string}}={state:'queued'};
    for(let attempt=0;attempt<50&&result.state!=='succeeded';attempt++){await new Promise(resolve=>setTimeout(resolve,20));result=(await(await request(`/api/v1/jobs/${jobId}`)).json()).data;}
    expect(result.state).toBe('succeeded');const url=`/api/v1/files/${result.result!.nodeId}/content`;
    expect((await request(url,{headers:{cookie:''}})).status).toBe(401);
    const get=await request(url);expect(get.status).toBe(200);expect(Buffer.from(await get.arrayBuffer())).toEqual(bytes);expect(get.headers.get('cache-control')).toBe('private, no-store');expect(get.headers.get('content-disposition')).toContain('attachment;');expect(get.headers.get('content-disposition')).toContain('%E6%B5%8B%E8%AF%95.svg');expect(get.headers.get('x-content-type-options')).toBe('nosniff');
  });
  it('isolates hosts, internal storage and private content; errors are not immutable',async()=>{
    expect((await request(key,{headers:{host:'unknown.test'}},true)).status).toBe(404);
    const digest=createHash('sha256').update(fixture).digest('hex');const internal=await request(`/_blob/${digest.slice(0,2)}/${digest.slice(2,4)}/${digest}`,{},true);expect(internal.status).toBe(404);
    const missing=await request('/general/win/missing.zip',{},true);expect(missing.status).toBe(404);expect(missing.headers.get('cache-control')).toBe('no-store');
    const noAuth=await request('/api/v1/files/root/content',{headers:{cookie:''}});expect(noAuth.status).toBe(401);
  });
  it('downloads readable public paths anonymously, including encoded folders, HEAD and byte ranges',async()=>{
    const workspace=await createSpace('public-readable');
    const folder=await request('/api/v1/folders',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({workspaceId:workspace.id,name:'中文 目录'})});expect(folder.status).toBe(201);
    const file=await addFile(workspace,'报告%20.svg',fixture,(await folder.json()).data.id);
    expect(file.url).toContain('/d/public-readable/%E4%B8%AD%E6%96%87%20%E7%9B%AE%E5%BD%95/');expect(file.url).toContain('%2520.svg');
    const get=await request(file.url,{},true);expect(get.status).toBe(200);expect(Buffer.from(await get.arrayBuffer())).toEqual(fixture);
    expect(get.headers.get('cache-control')).toBe('private, no-store');expect(get.headers.get('referrer-policy')).toBe('no-referrer');expect(get.headers.get('content-disposition')).toContain('attachment;');expect(get.headers.get('x-accel-redirect')).toBeNull();expect(get.headers.get('x-accel-limit-rate')).toBeNull();expect(get.headers.get('set-cookie')).toBeNull();
    const head=await request(file.url,{method:'HEAD'},true);expect(head.status).toBe(200);expect(head.headers.get('content-length')).toBe(String(fixture.length));expect((await head.arrayBuffer()).byteLength).toBe(0);
    const range=await request(file.url,{headers:{range:'bytes=17-42'}},true);expect(range.status).toBe(206);expect(Buffer.from(await range.arrayBuffer())).toEqual(fixture.subarray(17,43));
    expect((await request('/d/public-readable/not-found.zip',{},true)).status).toBe(404);
    expect((await request(`/api/v1/files/${file.id}/content`,{headers:{cookie:''}})).status).toBe(200);
  });
  it('requires private download credentials and immediately applies revocation and visibility changes',async()=>{
    let workspace=await createSpace('private-credentials','private');const file=await addFile(workspace,'private.zip');
    expect((await request(file.url,{headers:{cookie}},true)).status).toBe(401);
    const credential=await issueDownload(workspace,file.id);const get=await request(credential.url,{},true);expect(get.status).toBe(200);expect(Buffer.from(await get.arrayBuffer())).toEqual(fixture);
    const head=await request(file.url,{method:'HEAD',headers:{authorization:`Bearer ${credential.token}`}},true);expect(head.status).toBe(200);
    expect((await request(`/api/v1/workspaces/${workspace.id}/download-tokens/${credential.id}`,{method:'DELETE'})).status).toBe(204);
    expect((await request(credential.url,{},true)).status).toBe(401);
    const expired=await issueDownload(workspace,file.id);db.prepare('UPDATE workspace_download_tokens SET expires_at=created_at+1 WHERE id=?').run(expired.id);expect((await request(expired.url,{},true)).status).toBe(401);
    const previous=await issueDownload(workspace,file.id);workspace=await patchSpace(workspace,{visibility:'public'});expect((await request(file.url,{},true)).status).toBe(200);
    await patchSpace(workspace,{visibility:'private'});expect((await request(previous.url,{},true)).status).toBe(401);
  });
  it('overwrites spoofed IP/status headers and fails closed for unverified proxy visitors',async()=>{
    let workspace=await createSpace('ip-policy');const file=await addFile(workspace,'network.zip');workspace=await patchSpace(workspace,{blockedIps:['127.0.0.1/32']});
    const forged={'x-forwarded-for':'198.51.100.7','x-real-ip':'198.51.100.7','x-cloud-drive-client-ip-status':'direct','x-cd-test-realip':'198.51.100.7'};
    const blocked=await request(file.url,{headers:forged},true);expect(blocked.status).toBe(403);expect((await blocked.json()).error.code).toBe('IP_BLOCKED');
    expect((await request(`/api/v1/files/${file.id}/content`,{headers:forged})).status).toBe(403);
    const proxy=await request(file.url,{headers:{...forged,'cf-connecting-ip':'198.51.100.7','cf-ray':'test-ray'}},true);expect(proxy.status).toBe(503);expect((await proxy.json()).error.code).toBe('CLIENT_IP_UNVERIFIED');
    const caps=await request('/api/v1/capabilities',{headers:{'cf-connecting-ip':'198.51.100.7'}});expect((await caps.json()).data.clientIpStatus).toBe('unverified-proxy');
    workspace=await patchSpace(workspace,{blockedIps:['192.0.2.0/24']});expect((await request(file.url,{headers:{'x-forwarded-for':'192.0.2.10','x-cloud-drive-client-ip-status':'unverified-proxy'}},true)).status).toBe(200);
    await patchSpace(workspace,{blockedIps:[]});expect((await request(file.url,{headers:{'cf-ray':'test-ray'}},true)).status).toBe(200);
  });
  it('enforces actual Nginx transfer speed and removes the limit when set to zero',async()=>{
    let workspace=await createSpace('rate-policy');const bytes=Buffer.alloc(192*1024,42);const file=await addFile(workspace,'rate.bin',bytes);
    workspace=await patchSpace(workspace,{downloadRateLimit:65536});const started=performance.now();const limited=await request(file.url,{},true);const elapsed=performance.now()-started;
    expect(limited.status).toBe(200);expect(Buffer.from(await limited.arrayBuffer())).toEqual(bytes);expect(elapsed).toBeGreaterThan(1600);
    await patchSpace(workspace,{downloadRateLimit:0});const unlimitedStarted=performance.now();expect((await request(file.url,{},true)).status).toBe(200);expect(performance.now()-unlimitedStarted).toBeLessThan(elapsed);
  });
  it('rejects chunked raw PUT without Content-Length and reads actual Nginx logs',async()=>{
    const status=await new Promise<number>((resolve,reject)=>{const req=httpRequest(`${base}/general/win/chunked.zip`,{method:'PUT',headers:{host:sameOrigin?'drive.test':'download.test',authorization:`Bearer ${token}`,'if-none-match':'*','content-type':'application/octet-stream','transfer-encoding':'chunked'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode??0));});req.on('error',reject);req.end('bytes');});expect(status).toBe(411);
    await new Promise(resolve=>setTimeout(resolve,1200));
    const ctx:AppContext={db,config,auth:()=>{throw new Error('not used');},audit:()=>undefined};await collectLogs(ctx);
    const stats=db.prepare('SELECT SUM(body_bytes) AS bytes,SUM(request_count) AS count FROM download_aggregates').get() as {bytes:number;count:number};expect(stats.bytes).toBeGreaterThan(fixture.length);expect(stats.count).toBeGreaterThan(5);
    if(sameOrigin){
      const logs=await Promise.all([['admin',config.logSourceAdmin],['download',config.logSourceDownload]].map(async([kind,file])=>{
        const source=kind==='admin'?'admin':'download';
        const lines=(await readFile(file!,'utf8')).trim().split('\n');
        return lines.map(line=>parseLogLine(line,source)).filter(value=>value!==null);
      }));
      const [privateEntries,publicEntries]=logs;
      expect(privateEntries.some(row=>row.objectKey.startsWith('private:'))).toBe(true);
      expect(publicEntries.some(row=>row.objectKey==='general/win/nginx-fixture.zip')).toBe(true);
      expect(stats.bytes).toBe([...privateEntries,...publicEntries].reduce((sum,row)=>sum+row.bodyBytes,0));
      expect(stats.count).toBe(privateEntries.length+publicEntries.length);
      await collectLogs(ctx);
      expect(db.prepare('SELECT SUM(body_bytes) AS bytes,SUM(request_count) AS count FROM download_aggregates').get()).toEqual(stats);
    }
  });
  it('keeps query credentials out of access and error logs even when the upstream fails',async()=>{
    const workspace=await createSpace('logging-private','private');const file=await addFile(workspace,'secret.zip',Buffer.from('unique logging race fixture'));const credential=await issueDownload(workspace,file.id);
    expect((await request(credential.url,{},true)).status).toBe(200);
    disappearAfterAuthorization=file.digest;const vanished=await request(credential.url,{},true);expect(vanished.status).toBe(503);expect(vanished.headers.get('cache-control')).toContain('no-store');expect(vanished.headers.get('cache-control')).not.toContain('immutable');
    await app.close();expect((await request(credential.url,{},true)).status).toBe(502);
    expect((await request(`/api/v1/files/${file.id}/content?token=${credential.token}`,{headers:{cookie:''}})).status).toBe(502);
    await new Promise(resolve=>setTimeout(resolve,1200));
    for(const name of ['admin.access.log','download.access.log','admin.error.log','download.error.log','error.log']){
      const contents=await readFile(path.join(directory,'logs',name),'utf8').catch(()=> '');expect(contents,`${name} leaked a credential`).not.toContain(credential.token);
    }
    const logs=await readFile(config.logSourceDownload,'utf8');expect(logs).toContain(file.url);expect(logs).not.toContain('?token=');
  });
});
