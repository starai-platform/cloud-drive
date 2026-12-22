import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig } from '../../apps/api/src/config.js';
import { openDatabase, migrateDatabase } from '../../apps/api/src/db.js';
import { createUser } from '../../apps/api/src/auth.js';

const execute = promisify(execFile);
const wait = (milliseconds: number): Promise<void> => new Promise(resolve => setTimeout(resolve, milliseconds));
async function freePort(): Promise<number> {
  for(let attempt=0;attempt<30;attempt+=1){
    const base=18000+Math.floor(Math.random()*10000);const servers=[createServer(),createServer(),createServer()];
    try{
      for(const [index,server] of servers.entries())await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(base+index,'127.0.0.1',resolve);});
      return base;
    }catch{ /* Try another unused contiguous set. */ }
    finally{await Promise.all(servers.map(server=>new Promise<void>(resolve=>server.close(()=>resolve()))));}
  }
  throw new Error('No free contiguous local ports');
}

describe.skipIf(process.platform !== 'win32')('Windows local launcher with real Nginx', () => {
  const root = process.cwd();
  const launcher = path.join(root, 'scripts/start-windows.mjs');
  const control = path.join(root, '.tools/windows/launcher.json');
  let directory: string; let dataRoot: string; let child: ChildProcess; let output = ''; let basePort: number; let admin: string; let download: string; let cookie = ''; let csrf = '';
  const request = (endpoint: string, method = 'GET', body?: unknown): Promise<Response> => fetch(`${admin}/api/v1${endpoint}`, {
    method, headers: { origin: admin, cookie, 'x-csrf-token': csrf, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  beforeAll(async () => {
    const existing = await readFile(control, 'utf8').then(value => JSON.parse(value) as { pid: number }).catch(() => null);
    if (existing) { try { process.kill(existing.pid, 0); throw new Error('Stop the existing local launcher before running this integration test'); } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error; } }
    directory = await mkdtemp(path.join(root, '.tools/windows-launcher-')); dataRoot = path.join(directory, '本地数据 with spaces');
    await mkdir(dataRoot); basePort = await freePort();
    if (basePort > 65533) throw new Error('Unexpected ephemeral port');
    admin = `http://127.0.0.1:${basePort + 1}`; download = `http://127.0.0.1:${basePort + 2}`;
    const config = loadConfig({ APP_DATA_ROOT: dataRoot }); const db = openDatabase(config); migrateDatabase(db);
    await createUser(db, 'windowstest', 'windows-test-password'); db.close();
    child = spawn(process.execPath, [launcher, '--no-open', '--data-dir', dataRoot, '--port', String(basePort)], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', chunk => { output += String(chunk); }); child.stderr?.on('data', chunk => { output += String(chunk); });
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (child.exitCode !== null) throw new Error(output);
      const state = await readFile(control, 'utf8').then(value => JSON.parse(value) as {phase:string;dataRoot:string}).catch(() => null);
      if (state?.phase === 'ready' && state.dataRoot === dataRoot) return;
      await wait(100);
    }
    throw new Error(`Launcher did not become ready: ${output}`);
  });
  afterAll(async () => {
    const state = await readFile(control, 'utf8').then(value => JSON.parse(value) as { dataRoot:string }).catch(() => null);
    if (state?.dataRoot === dataRoot) await execute(process.execPath, [launcher, '--stop'], { cwd: root, windowsHide: true, timeout: 35000 });
    if (child?.exitCode === null) await Promise.race([new Promise(resolve => child.once('exit', resolve)), wait(5000)]);
    if (child?.exitCode === null) child.kill();
    if (directory && path.dirname(directory) === path.join(root, '.tools')) await rm(directory, { recursive: true, force: true });
  });
  it('serves the built management page and keeps the configured port in proxy Host headers', async () => {
    const page = await fetch(admin); expect(page.status).toBe(200); expect(await page.text()).toContain('/assets/');
    const live = await request('/health/live'); expect(live.status).toBe(200);
    const login = await request('/auth/login', 'POST', { username: 'windowstest', password: 'windows-test-password' }); expect(login.status).toBe(200);
    const session = await login.json(); cookie = login.headers.get('set-cookie')!.split(';')[0]!; csrf = session.data.csrfToken;
  });
  it('uploads and downloads the exact private file with Range through the local Nginx', async () => {
    const bytes = Buffer.from('Windows launcher exact private bytes'); const sha256 = createHash('sha256').update(bytes).digest('hex');
    const creation = await request('/uploads', 'POST', { target: {kind:'file',parentId:'root',name:'本地附件.txt'},size:bytes.length,sha256 }); expect(creation.status).toBe(201);
    const upload = (await creation.json()).data;
    const part = await fetch(`${admin}/api/v1/uploads/${upload.id}/parts/0`, { method:'PUT', headers:{cookie,origin:admin,'x-csrf-token':csrf,'content-type':'application/octet-stream','x-part-sha256':sha256},body:bytes }); expect(part.status).toBe(201);
    const completion = await request(`/uploads/${upload.id}/complete`, 'POST', {}); expect(completion.status).toBe(202); const jobId = (await completion.json()).data.jobId;
    let job: {state:string;result?:{nodeId:string}} = {state:'queued'};
    for (let attempt=0;attempt<100&&job.state!=='succeeded';attempt+=1) { await wait(50); job=(await(await request(`/jobs/${jobId}`)).json()).data; }
    expect(job.state).toBe('succeeded'); const url=`${admin}/api/v1/files/${job.result!.nodeId}/content`;
    const full=await fetch(url,{headers:{cookie}});expect(full.status).toBe(200);expect(Buffer.from(await full.arrayBuffer())).toEqual(bytes);
    const range=await fetch(url,{headers:{cookie,range:'bytes=0-6'}});expect(range.status).toBe(206);expect(Buffer.from(await range.arrayBuffer())).toEqual(bytes.subarray(0,7));
    expect((await fetch(url)).status).toBe(401);
  });
  it('serves anonymous artifacts on the separate download port and leaves bound keys immutable', async () => {
    const issue=await request('/tokens','POST',{label:'Windows launcher fixture',scopes:['artifact:write'],prefixes:['general/win/']});expect(issue.status).toBe(201);
    const token=(await issue.json()).data.token;const bytes=Buffer.from('raw Windows artifact bytes');const url=`${download}/general/win/ui-windows-local.zip`;
    const put=()=>fetch(url,{method:'PUT',headers:{authorization:`Bearer ${token}`,'content-type':'application/octet-stream','if-none-match':'*'},body:bytes});
    expect((await put()).status).toBe(201);expect((await put()).status).toBe(412);
    const get=await fetch(url);expect(get.status).toBe(200);expect(Buffer.from(await get.arrayBuffer())).toEqual(bytes);
    expect((await fetch(`${admin}/api/v1/artifacts/assets`)).status).toBe(401);
  });
  it('repeated start reuses the running instance and stop preserves the database and files', async () => {
    const prior=JSON.parse(await readFile(control,'utf8')) as {pid:number};
    const repeated=await execute(process.execPath,[launcher,'--no-open','--data-dir',dataRoot,'--port',String(basePort)],{cwd:root,windowsHide:true,timeout:15000});expect(repeated.stdout).toContain('已在启动或运行');
    expect((JSON.parse(await readFile(control,'utf8')) as {pid:number}).pid).toBe(prior.pid);
    await execute(process.execPath,[launcher,'--stop'],{cwd:root,windowsHide:true,timeout:35000});
    for(let attempt=0;attempt<30&&child.exitCode===null;attempt+=1)await wait(100);
    expect(child.exitCode).toBe(0);
    await expect(fetch(admin,{signal:AbortSignal.timeout(1000)})).rejects.toThrow();
    const config=loadConfig({APP_DATA_ROOT:dataRoot});const db=openDatabase(config);expect((db.prepare('SELECT COUNT(*) AS count FROM users').get() as {count:number}).count).toBe(1);expect((db.prepare('SELECT COUNT(*) AS count FROM nodes WHERE kind=\'file\'').get() as {count:number}).count).toBe(1);db.close();
    expect(await readFile(control,'utf8').catch(()=>null)).toBeNull();
  });
  it('refuses to place the private database inside the static website directory', async () => {
    await expect(execute(process.execPath,[launcher,'--check','--data-dir',path.join(root,'apps/web/dist/private-data')],{cwd:root,windowsHide:true,timeout:15000})).rejects.toMatchObject({code:1,stderr:expect.stringContaining('静态网站目录')});
  });
});
