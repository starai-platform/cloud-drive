import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {spawn,execFileSync,type ChildProcess} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createServer,request as httpRequest} from 'node:http';
import type {FastifyInstance} from 'fastify';
import type Database from 'better-sqlite3';
import {loadConfig} from '../../apps/api/src/config.js';
import {openDatabase,migrateDatabase} from '../../apps/api/src/db.js';
import {createUser} from '../../apps/api/src/auth.js';
import {createApp} from '../../apps/api/src/app.js';
import {collectLogs,parseLogLine} from '../../apps/api/src/operations/metrics.js';
import type {AppContext} from '../../apps/api/src/context.js';

const freePort=async():Promise<number>=>{
  const server=createServer();await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();if(!address||typeof address==='string')throw new Error('No port');
  await new Promise<void>(resolve=>server.close(()=>resolve()));return address.port;
};
describe.each([false,true])('real Nginx download protocol (same origin: %s)',sameOrigin=>{
  let app:FastifyInstance;let db:Database.Database;let directory:string;let nginx:ChildProcess;let base:string;let cookie:string;let csrf:string;let token:string;let port:number;
  let config:ReturnType<typeof loadConfig>;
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
    config=loadConfig({APP_DATA_ROOT:path.join(directory,'data'),ADMIN_ORIGIN:'http://drive.test',DOWNLOAD_ORIGIN:sameOrigin?'http://drive.test':'http://download.test',MIN_FREE_DISK_BYTES:'0',MIN_FREE_DISK_PERCENT:'0',LOG_SOURCE_DOWNLOAD:path.join(directory,'logs/download.access.log'),LOG_SOURCE_ADMIN:path.join(directory,'logs/admin.access.log')});
    db=openDatabase(config);migrateDatabase(db);await createUser(db,'httpadmin','real-http-password');app=await createApp({config,db,logger:false});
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
        .replaceAll('http://127.0.0.1:7310',`http://127.0.0.1:${address.port}`)
        .replaceAll('/www/wwwlogs/cloud-drive/',`${slash(path.join(directory,'logs'))}/`)
        .replace('/www/wwwroot/cloud-drive/apps/web/dist',slash(path.resolve('apps/web/dist')));
      return `server { listen 127.0.0.1:${port}; server_name ${host}; ${body} }`;
    };
    const conf=`worker_processes 1; daemon off; master_process off; pid logs/nginx.pid; error_log logs/error.log info;
      events { worker_connections 128; } http { ${logs} gzip off; server { listen 127.0.0.1:${port} default_server; server_name _; return 404; } ${await server('drive.test',false)} ${sameOrigin?'':await server('download.test',true)} }`;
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
  it('creates via original raw PUT and enforces conditions and immutable keys',async()=>{
    const upload=(body:Buffer,conditional=true)=>request(key,{method:'PUT',headers:{authorization:`Bearer ${token}`,'content-type':'application/octet-stream',...(conditional?{'if-none-match':'*'}:{})},body:new Uint8Array(body)},true);
    expect((await upload(fixture,false)).status).toBe(428);expect((await upload(fixture)).status).toBe(201);expect((await upload(Buffer.from('replacement'))).status).toBe(412);
    const get=await request(key,{},true);expect(get.status).toBe(200);expect(Buffer.from(await get.arrayBuffer())).toEqual(fixture);expect(get.headers.get('content-encoding')).toBeNull();expect(get.headers.get('location')).toBeNull();expect(get.headers.get('cache-control')).toContain('immutable');expect(get.headers.get('content-type')).toBe('application/octet-stream');expect(get.headers.get('content-disposition')).toContain('attachment;');expect(get.headers.get('x-content-type-options')).toBe('nosniff');
  });
  it('keeps management routes separate from public asset credentials and missing keys',async()=>{
    const page=await request('/files');expect(page.status).toBe(200);expect(await page.text()).toContain('<div id="app">');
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
});
