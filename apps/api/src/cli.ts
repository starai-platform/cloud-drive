import { randomUUID } from 'node:crypto';
import { emitKeypressEvents, type Key } from 'node:readline';
import { createInterface as createPromisesInterface } from 'node:readline/promises';
import { statfs } from 'node:fs/promises';
import { loadConfig } from './config.js';
import { openDatabase, migrateDatabase, verifyDatabaseMigrations } from './db.js';
import { createUser } from './auth.js';
import type { AppContext } from './context.js';
import { initializeStorage, checkDisk } from './storage.js';
import { createBackup, verifyBackup, restoreBackup, verifyRestoredDirectory } from './operations/backup.js';
import { collectLogs } from './operations/metrics.js';
import { planGc, applyGc } from './operations/gc.js';
import { runMaintenance } from './operations/maintenance.js';
import { applyStoredSettings } from './settings.js';

const print = (value: unknown): void => { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); };

async function readSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('创建管理员需要交互终端，密码不能通过命令行参数提供');
  process.stderr.write(prompt);
  const previousRaw = process.stdin.isRaw;
  emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise<string>((resolve, reject) => {
    let password = '';
    const cleanup = (): void => {
      process.stdin.removeListener('keypress', onKey);
      process.stdin.setRawMode(Boolean(previousRaw));
      process.stdin.pause();
      process.stderr.write('\n');
    };
    const onKey = (text: string | undefined, key: Key): void => {
      if (key.ctrl && key.name === 'c') { cleanup(); reject(new Error('已取消创建用户')); return; }
      if (key.name === 'return' || key.name === 'enter') { cleanup(); resolve(password); return; }
      if (key.name === 'backspace') { password = [...password].slice(0, -1).join(''); return; }
      if (text && !key.ctrl && !key.meta && !/[\u0000-\u001f\u007f]/.test(text)) password += text;
    };
    process.stdin.on('keypress', onKey);
  });
}

const requireArgument = (value: string | undefined, usage: string): string => {
  if (!value) throw new Error(`用法：${usage}`);
  return value;
};

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') {
    process.stdout.write('migrate | user:create [username] [admin|maintainer|viewer] | storage:verify | backup:create | backup:verify <directory> | restore:create <backup-directory> <new-directory> | restore:verify <directory> | metrics:collect | maintenance:run | gc:plan | gc:apply <plan-id>\n');
    return;
  }
  if (args.some(arg => arg.toLowerCase().includes('password'))) throw new Error('禁止在命令行参数中传递密码');
  if (command === 'backup:verify') { print(await verifyBackup(requireArgument(args[0], 'backup:verify <directory>'))); return; }
  if (command === 'restore:create') {
    print(await restoreBackup(requireArgument(args[0], 'restore:create <backup-directory> <new-directory>'), requireArgument(args[1], 'restore:create <backup-directory> <new-directory>')));
    return;
  }
  if (command === 'restore:verify') { print(await verifyRestoredDirectory(requireArgument(args[0], 'restore:verify <directory>'))); return; }
  const config = loadConfig();
  const db = openDatabase(config);
  const ctx: AppContext = {
    config, db, auth: () => { throw new Error('CLI authentication is not an HTTP session'); },
    audit: (_principal, action, resourceType, resourceId, requestId, details = {}) => {
      db.prepare("INSERT INTO audit_events(actor_type,action,resource_type,resource_id,result,request_id,details_json,created_at) VALUES ('system',?,?,?,'success',?,?,?)")
        .run(action, resourceType, resourceId, requestId, JSON.stringify(details), Date.now());
    },
  };
  try {
    if (command === 'migrate') { migrateDatabase(db); print({ migrated: true }); return; }
    verifyDatabaseMigrations(db);
    // CLI commands (scheduled maintenance/backup/GC) must honour admin-edited runtime settings.
    applyStoredSettings(ctx);
    if (command === 'user:create') {
      const prompt = createPromisesInterface({ input: process.stdin, output: process.stdout });
      const username = args[0] ?? await prompt.question('账号名称：');
      prompt.close();
      const role = args[1] ?? 'admin';
      if (!['admin', 'maintainer', 'viewer'].includes(role)) throw new Error('账号角色无效');
      const password = await readSecret('密码（输入隐藏）：');
      const confirmation = await readSecret('再次输入密码：');
      if (password !== confirmation) throw new Error('两次输入的密码不一致');
      const id = await createUser(db, username, password, role as 'admin' | 'maintainer' | 'viewer');
      ctx.audit(null, 'user.create.cli', 'user', id, randomUUID());
      print({ id, username, role });
      return;
    }
    await initializeStorage(config.dataRoot);
    if (command === 'storage:verify') {
      await checkDisk(config.dataRoot, 0, config.minFreeDiskBytes, config.minFreeDiskPercent);
      const disk = await statfs(config.dataRoot);
      print({ storageVerified: true, hardLinks: true, fsync: true, sameDevice: true,
        directoryFsync: process.platform === 'win32' ? 'not available on Windows; validate on Ubuntu' : true,
        totalBytes: disk.blocks * disk.bsize, freeBytes: disk.bavail * disk.bsize });
      return;
    }
    if (command === 'backup:create') { print(await createBackup(ctx)); return; }
    if (command === 'metrics:collect') { print(await collectLogs(ctx)); return; }
    if (command === 'maintenance:run') { print(await runMaintenance(ctx)); return; }
    if (command === 'gc:plan') { print(planGc(ctx)); return; }
    if (command === 'gc:apply') { print(applyGc(ctx, requireArgument(args[0], 'gc:apply <plan-id>'))); return; }
    throw new Error(`未知命令：${command}`);
  } finally { db.close(); }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : '命令执行失败'}\n`);
  process.exitCode = 1;
});
