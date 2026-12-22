import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const checker = fileURLToPath(new URL('../scripts/check-repo.mjs', import.meta.url));
let fixture: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: fixture, stdio: 'pipe' });
const check = (...args: string[]) => spawnSync(process.execPath, [checker, ...args], { cwd: fixture, encoding: 'utf8' });
const write = (name: string, content: string | Buffer) => {
  const target = path.join(fixture, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
};

describe('GitHub submission guard', () => {
  beforeEach(() => {
    fixture = mkdtempSync(path.join(tmpdir(), 'cloud-drive-repo-check-'));
    git('init', '-b', 'main');
    write('.gitignore', '.env\ndata/\nnode_modules/\n');
  });
  afterEach(() => {
    if (path.dirname(fixture) === path.resolve(tmpdir()) && path.basename(fixture).startsWith('cloud-drive-repo-check-')) {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
  it('accepts source and examples while excluding local dependencies and data', () => {
    write('.env.example', 'PORT=7310\n');
    write('apps/api/src/example.ts', 'export const value = 1;\n');
    write('data/private.txt', 'local data');
    write('node_modules/example/index.js', 'dependency');
    const result = check();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('3 submission candidate files');
  });
  it('rejects an ignored environment file that was force staged', () => {
    write('.env', 'PORT=7310\n');
    git('add', '-f', '.env');
    const result = check('--staged');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('.env: local data');
  });
  it('reads staged bytes even when the working copy has already been sanitized', () => {
    const credential = `ghp_${'a'.repeat(40)}`;
    write('config.txt', credential);
    git('add', 'config.txt');
    write('config.txt', 'TOKEN comes from the environment\n');
    expect(check().status).toBe(0);
    const result = check('--staged');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('config.txt: possible GitHub token');
    expect(result.stderr).not.toContain(credential);
  });
  it('detects a SQLite database even with a misleading extension', () => {
    write('snapshot.bin', Buffer.from('SQLite format 3\0example'));
    const result = check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('snapshot.bin: SQLite database content');
  });
});
