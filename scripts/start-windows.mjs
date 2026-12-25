import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { access, mkdir, open, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const tools = path.join(root, '.tools');
const control = path.join(tools, 'windows');
const lockPath = path.join(control, 'launcher.json');
const stopPath = path.join(control, 'stop.json');
const nginxPath = path.join(tools, 'nginx-1.30.9/nginx.exe');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const exists = target => access(target).then(() => true, () => false);
const readJson = target => readFile(target, 'utf8').then(JSON.parse).catch(() => null);
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const alive = pid => {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};
const running = child => child && child.exitCode === null && child.signalCode === null;

function options() {
  const { values } = parseArgs({ options: {
    'data-dir': { type: 'string' }, port: { type: 'string', default: '7310' },
    'no-open': { type: 'boolean' }, stop: { type: 'boolean' }, check: { type: 'boolean' }, repair: { type: 'boolean' },
  } });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65533) throw new Error('--port 必须在 1024–65533 之间');
  const dataRoot = path.resolve(root, values['data-dir'] ?? 'data/windows-local');
  const relativeToWeb = path.relative(path.join(root, 'apps/web/dist'), dataRoot);
  if (!relativeToWeb || relativeToWeb !== '..' && !relativeToWeb.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeToWeb)) throw new Error('本地数据目录不能放在 apps/web/dist 静态网站目录内。');
  return { port, dataRoot, openBrowser: !values['no-open'], stop: values.stop, check: values.check, repair: values.repair,
    adminOrigin: `http://127.0.0.1:${port + 1}`, downloadOrigin: `http://127.0.0.1:${port + 2}` };
}

function findNpm() {
  const located = spawnSync('where.exe', ['npm.cmd'], { encoding: 'utf8', windowsHide: true });
  const directories = [...new Set([...(located.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).map(value => path.dirname(value)), path.dirname(process.execPath)])];
  for (const directory of directories) {
    const cli = path.join(directory, 'node_modules/npm/bin/npm-cli.js');
    const result = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', windowsHide: true });
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(result.stdout?.trim() ?? '');
    if (result.status === 0 && match && (Number(match[1]) > 11 || Number(match[1]) === 11 && Number(match[2]) >= 16)) return cli;
  }
  throw new Error('需要 npm 11.16 或更高版本。请先更新 npm，然后重新双击启动。');
}

function browser(origin) {
  const child = spawn('explorer.exe', [origin], { windowsHide: true, stdio: 'ignore' });
  child.on('error', () => console.log(`请手动打开：${origin}`));
  child.unref();
}

async function probePort(port) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', () => reject(new Error(`端口 ${port} 已被占用，请先关闭占用程序，或使用 --port 指定其他端口。`)));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
  });
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function environment(settings) {
  return { ...process.env, NODE_ENV: 'development', HOST: '127.0.0.1', PORT: String(settings.port),
    ADMIN_ORIGIN: settings.adminOrigin, DOWNLOAD_ORIGIN: settings.downloadOrigin, COOKIE_SECURE: 'false', TRUST_PROXY: '127.0.0.1',
    APP_DATA_ROOT: settings.dataRoot, SQLITE_PATH: path.join(settings.dataRoot, 'metadata/cloud-drive.db'),
    BACKUP_LOCAL_DIR: path.join(settings.dataRoot, 'backups'),
    LOG_SOURCE_DOWNLOAD: path.join(settings.dataRoot, '.windows-runtime/logs/download.access.log'),
    LOG_SOURCE_ADMIN: path.join(settings.dataRoot, '.windows-runtime/logs/admin.access.log'),
    ARTIFACT_EDITIONS: 'general,zhangyuge', ARTIFACT_PLATFORMS: 'win,mac',
    MIN_FREE_DISK_BYTES: process.env.CLOUD_DRIVE_LOCAL_MIN_FREE_BYTES ?? '1073741824',
    MIN_FREE_DISK_PERCENT: process.env.CLOUD_DRIVE_LOCAL_MIN_FREE_PERCENT ?? '5',
  };
}

async function fingerprints() {
  const lock = await readFile(path.join(root, 'package-lock.json'));
  const dependencies = digest(Buffer.concat([lock, Buffer.from(`${process.version}:${process.arch}:${process.platform}`)]));
  const hash = createHash('sha256').update(dependencies);
  const visit = async directory => {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) { await visit(target); continue; }
      if (entry.isFile()) hash.update(path.relative(root, target)).update('\0').update(await readFile(target)).update('\0');
    }
  };
  for (const directory of ['apps/api/src', 'apps/web/src', 'packages/contracts/src']) await visit(path.join(root, directory));
  for (const filename of ['package.json', 'tsconfig.base.json', 'apps/api/tsconfig.json', 'apps/api/package.json', 'apps/web/index.html', 'apps/web/tsconfig.json', 'apps/web/package.json', 'apps/web/vite.config.ts', 'packages/contracts/package.json', 'packages/contracts/tsconfig.json', 'scripts/start-windows.mjs']) hash.update(await readFile(path.join(root, filename)));
  return { dependencies, build: hash.digest('hex') };
}

async function validInstalledTree(npm) {
  const installed = await readJson(path.join(root, 'node_modules/.package-lock.json'));
  const locked = await readJson(path.join(root, 'package-lock.json'));
  if (!installed?.packages || !locked?.packages) return false;
  const matches = Object.entries(installed.packages).every(([name, item]) => !item.integrity || item.integrity === locked.packages[name]?.integrity && item.version === locked.packages[name]?.version);
  if (!matches) return false;
  return spawnSync(process.execPath, [npm, 'ls', '--all', '--json'], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 }).status === 0;
}

function nginxQuoted(value) {
  if (/[\r\n"$]/.test(value)) throw new Error('本地路径不能包含换行、双引号或 $，请使用其他目录。');
  return `"${value.replaceAll('\\', '/')}"`;
}

async function nginxConfig(settings) {
  const runtime = path.join(settings.dataRoot, '.windows-runtime');
  await mkdir(path.join(runtime, 'logs'), { recursive: true });
  await mkdir(path.join(runtime, 'temp'), { recursive: true });
  const load = filename => readFile(path.join(root, 'deploy/nginx', filename), 'utf8');
  const blob = (await load('blob-internal.inc')).replace('disable_symlinks on;', '# Not supported by Nginx on Windows.')
    .replace('alias /www/cloud-drive-data/blobs/;', `alias ${nginxQuoted(path.join(settings.dataRoot, 'blobs') + path.sep)};`);
  const proxy = (await load('proxy-common.inc')).replace('proxy_set_header Host $host;', 'proxy_set_header Host $http_host;');
  const server = async (download, port) => {
    const name = download ? 'download' : 'admin';
    const body = (await load(`${name}.server.inc`))
      .replace('include /www/wwwroot/cloud-drive/deploy/nginx/blob-internal.inc;', blob)
      .replaceAll('include /www/wwwroot/cloud-drive/deploy/nginx/proxy-common.inc;', proxy)
      .replaceAll('error_log /dev/null;', 'error_log nul;')
      .replaceAll('http://127.0.0.1:7310', `http://127.0.0.1:${settings.port}`)
      .replace('root /www/wwwroot/cloud-drive/apps/web/dist;', `root ${nginxQuoted(path.join(root, 'apps/web/dist'))};`)
      .replace(`/www/wwwlogs/cloud-drive/${name}.access.log`, nginxQuoted(path.join(runtime, `logs/${name}.access.log`)))
      .replace(`/www/wwwlogs/cloud-drive/${name}.error.log`, nginxQuoted(path.join(runtime, `logs/${name}.error.log`)));
    return `server { listen 127.0.0.1:${port}; server_name 127.0.0.1; if ($http_host != "127.0.0.1:${port}") { return 404; } ${body} }`;
  };
  const configuration = `worker_processes 1; daemon off; master_process off; pid logs/nginx.pid; error_log logs/nginx.error.log warn;
events { worker_connections 256; }
http { include ${nginxQuoted(path.join(tools, 'nginx-1.30.9/conf/mime.types'))}; default_type application/octet-stream;
${await load('http-context.conf')}
${await server(false, settings.port + 1)}
${await server(true, settings.port + 2)}
}`;
  await writeFile(path.join(runtime, 'nginx.conf'), configuration, 'utf8');
  return { runtime, arguments: ['-p', './', '-c', 'nginx.conf'] };
}

async function stopExisting() {
  const state = await readJson(lockPath);
  if (!state || !alive(state.pid)) { console.log('云盘当前没有运行。'); return; }
  if (typeof state.nonce !== 'string') throw new Error('运行记录无效，无法确认要停止的实例。');
  await writeFile(stopPath, JSON.stringify({ pid: state.pid, nonce: state.nonce }));
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const current = await readJson(lockPath);
    if (!current || current.nonce !== state.nonce || !alive(state.pid)) { console.log('云盘已停止，文件和账号数据已保留。'); return; }
    await sleep(250);
  }
  throw new Error('云盘仍在处理关闭任务，请查看启动窗口。');
}

async function launch(settings, npm) {
  await mkdir(control, { recursive: true });
  const previous = await readJson(lockPath);
  if (previous && alive(previous.pid)) {
    console.log(`云盘已在启动或运行，请查看原启动窗口。\n管理地址：${previous.adminOrigin}`);
    if (settings.openBrowser && previous.phase === 'ready') browser(previous.adminOrigin);
    return;
  }
  if (await exists(lockPath)) {
    const info = await stat(lockPath);
    if (!previous && Date.now() - info.mtimeMs < 60000) throw new Error('另一个启动窗口正在初始化，请稍后查看该窗口。');
    await unlink(lockPath);
  }
  const lock = await open(lockPath, 'wx');
  const nonce = randomUUID();
  const state = { pid: process.pid, nonce, adminOrigin: settings.adminOrigin, dataRoot: settings.dataRoot, phase: 'starting' };
  await lock.writeFile(JSON.stringify(state)); await lock.close();
  const children = new Map();
  const env = environment(settings);
  let stopping = false;
  let completed;
  const lifetime = new Promise(resolve => { completed = resolve; });
  let shutdownPromise;
  let nginx;
  const removeOwnedLock = async () => { if ((await readJson(lockPath))?.nonce === nonce) await unlink(lockPath).catch(() => undefined); };
  const terminate = async child => {
    if (!running(child)) return;
    const graceful = child.connected;
    if (graceful) child.send('shutdown', () => undefined);
    await new Promise(resolve => {
      const finished = () => { clearTimeout(timer); child.off('exit', finished); resolve(); };
      const timer = setTimeout(finished, graceful ? 15000 : 2000);
      child.once('exit', finished);
      if (!running(child)) finished();
    });
    if (running(child)) spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  };
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    stopping = true;
    shutdownPromise = (async () => {
      clearInterval(stopTimer);
      console.log('\n正在停止云盘服务…');
      if (nginx) spawnSync(nginxPath, ['-s', 'quit', ...nginx.arguments], { cwd: nginx.runtime, windowsHide: true, stdio: 'ignore' });
      await Promise.all([...children.values()].map(terminate));
      await removeOwnedLock(); completed();
    })();
    return shutdownPromise;
  };
  const stopTimer = setInterval(() => { void readJson(stopPath).then(async value => {
    if (value?.nonce !== nonce || value.pid !== process.pid) return;
    await unlink(stopPath).catch(() => undefined); await shutdown();
  }).catch(error => console.error(error.message)); }, 500);
  const run = (label, executable, args, background = false, cwd = root, overrides = {}) => {
    if (stopping) return Promise.reject(new Error('启动已取消'));
    const child = spawn(executable, args, { cwd, env: { ...env, ...overrides }, windowsHide: true, stdio: background && label === 'API' ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit' });
    children.set(label, child);
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        children.delete(label);
        if (stopping && !background) { reject(new Error('启动已取消')); return; }
        if (code === 0 || stopping) resolve(); else reject(new Error(`${label} 退出（${code ?? signal}），请查看上方错误。`));
      });
    });
    if (!background) return done;
    void done.then(() => { if (!stopping) { process.exitCode = 1; console.error(`${label} 已停止。`); void shutdown(); } }, error => { console.error(error.message); process.exitCode = 1; void shutdown(); });
    return Promise.resolve();
  };
  const waitReady = async url => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (stopping) throw new Error('启动已取消');
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (response?.ok) return;
      await sleep(200);
    }
    throw new Error(`服务未能就绪：${url}`);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.once(signal, () => { void shutdown(); });
  try {
    await Promise.all([settings.port, settings.port + 1, settings.port + 2].map(probePort));
    const fingerprintsNow = await fingerprints();
    const installedMarker = await readFile(path.join(control, 'install.sha256'), 'utf8').catch(() => '');
    const modulesPresent = await exists(path.join(root, 'node_modules/.package-lock.json'));
    if (settings.repair || !modulesPresent || installedMarker !== fingerprintsNow.dependencies && !await validInstalledTree(npm)) {
      console.log('[1/5] 正在安装锁文件中的依赖，首次运行需要联网…');
      await run('依赖安装', process.execPath, [npm, 'ci', '--include=dev']);
    } else console.log('[1/5] 项目依赖已就绪。');
    await writeFile(path.join(control, 'install.sha256'), fingerprintsNow.dependencies);
    const Database = (await import('better-sqlite3')).default;
    const buildMarker = await readFile(path.join(control, 'build.sha256'), 'utf8').catch(() => '');
    const outputs = await Promise.all(['apps/api/dist/main.js', 'apps/api/dist/cli.js', 'apps/web/dist/index.html', 'packages/contracts/dist/index.js'].map(filename => exists(path.join(root, filename))));
    if (settings.repair || buildMarker !== fingerprintsNow.build || outputs.some(value => !value)) {
      console.log('[2/5] 正在构建管理界面和 API…'); await run('项目构建', process.execPath, [npm, 'run', 'build'], false, root, { NODE_ENV: 'production' });
      await writeFile(path.join(control, 'build.sha256'), fingerprintsNow.build);
    } else console.log('[2/5] 已有构建可以复用。');
    console.log('[3/5] 检查独立本地数据库和存储目录…');
    await run('数据库迁移', process.execPath, ['apps/api/dist/cli.js', 'migrate']);
    const db = new Database(env.SQLITE_PATH);
    const administrator = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='admin' AND disabled_at IS NULL").get(); db.close();
    if (administrator.count === 0) {
      console.log('\n首次使用，请创建管理员账号。密码输入不会显示，至少 12 个字符。');
      await run('创建管理员', process.execPath, ['apps/api/dist/cli.js', 'user:create']);
    }
    await run('存储检查', process.execPath, ['apps/api/dist/cli.js', 'storage:verify']);
    console.log('[4/5] 检查本地下载组件…');
    const validNginx = await readFile(nginxPath).then(bytes => digest(bytes) === NGINX_EXE_SHA256).catch(() => false);
    if (!validNginx) await run('安装 Nginx', 'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts/install-nginx-windows.ps1'), '-ToolsDirectory', tools]);
    if (digest(await readFile(nginxPath)) !== NGINX_EXE_SHA256) throw new Error('Nginx 程序校验失败，请使用 --repair 重试。');
    nginx = await nginxConfig(settings);
    await run('Nginx 配置检查', nginxPath, ['-t', ...nginx.arguments], false, nginx.runtime);
    console.log('[5/5] 启动本地服务…');
    await run('API', process.execPath, ['apps/api/dist/main.js'], true);
    await waitReady(`http://127.0.0.1:${settings.port}/api/v1/health/ready`);
    await run('Nginx', nginxPath, nginx.arguments, true, nginx.runtime);
    await waitReady(`${settings.adminOrigin}/api/v1/health/live`);
    await writeFile(lockPath, JSON.stringify({ ...state, phase: 'ready' }));
    console.log(`\n云盘已启动\n管理页面：${settings.adminOrigin}\n下载地址：${settings.downloadOrigin}\n本地数据：${settings.dataRoot}\n\n请保留此窗口。按 Ctrl+C 或双击“停止云盘.cmd”停止服务。\n`);
    if (settings.openBrowser) browser(settings.adminOrigin);
    await lifetime;
  } catch (error) {
    if (!stopping) { process.exitCode = 1; console.error(`\n启动失败：${error.message}`); }
    await shutdown();
  }
}

// Hash of the nginx.exe contained in the pinned official nginx/Windows 1.30.9 archive.
const NGINX_EXE_SHA256 = '74889462ac1791524003f914dcc1a21c6aa257f32879417d556723a100ed0d01';
try {
  if (process.platform !== 'win32') throw new Error('此启动脚本适用于 Windows。');
  if (Number(process.versions.node.split('.')[0]) !== 24) throw new Error('需要 Node.js 24，请安装后重新双击：https://nodejs.org/en/download');
  const settings = options();
  if (settings.stop) await stopExisting();
  else {
    const npm = findNpm();
    if (settings.check) {
      const existing = await readJson(lockPath);
      if (!existing || !alive(existing.pid)) await Promise.all([settings.port, settings.port + 1, settings.port + 2].map(probePort));
      console.log(`环境检查通过：Node ${process.version}，npm ≥ 11.16。\n管理页面：${settings.adminOrigin}\n下载地址：${settings.downloadOrigin}\n本地数据：${settings.dataRoot}`);
    } else await launch(settings, npm);
  }
} catch (error) { console.error(`\n${error.message}`); process.exitCode = 1; }
