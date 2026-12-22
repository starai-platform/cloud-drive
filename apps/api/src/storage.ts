import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, link, lstat, mkdir, open, stat, statfs, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { fail } from './http.js';

export interface FileDigest { size: number; sha256: string; sha512: string }
export const isSha256 = (value: string): boolean => /^[a-f0-9]{64}$/.test(value);
export const blobKey = (sha256: string): string => {
  if (!isSha256(sha256)) fail(400, 'INVALID_HASH', '摘要格式无效');
  return `${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
};
export const blobPath = (root: string, sha256: string): string => join(root, 'blobs', blobKey(sha256));
export const stagingPath = (root: string): string => join(root, 'staging', `${randomUUID()}.part`);

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return; // Windows does not expose POSIX directory fsync.
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function safeDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o750 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) fail(503, 'STORAGE_UNAVAILABLE', '存储目录不可用');
}

export async function initializeStorage(root: string): Promise<void> {
  await safeDirectory(root);
  for (const name of ['blobs', 'staging', 'uploads', 'quarantine', 'backups']) await safeDirectory(join(root, name));
  const devices = await Promise.all(['blobs', 'staging', 'uploads'].map(name => stat(join(root, name))));
  if (!devices.every(info => info.dev === devices[0]?.dev)) fail(503, 'STORAGE_UNAVAILABLE', '上传和文件存储必须位于同一文件系统');
  const source = stagingPath(root);
  const target = `${source}.link`;
  const handle = await open(source, 'wx', 0o640);
  try {
    await handle.sync();
    await handle.close();
    await link(source, target);
    await syncDirectory(dirname(source));
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(source).catch(() => undefined);
    await unlink(target).catch(() => undefined);
  }
}

export async function checkDisk(root: string, required: number, minBytes: number, minPercent: number): Promise<void> {
  const space = await statfs(root);
  const free = space.bavail * space.bsize;
  const guard = Math.max(minBytes, Math.ceil(space.blocks * space.bsize * minPercent / 100));
  if (free - required < guard) fail(507, 'INSUFFICIENT_STORAGE', '磁盘保护线不足，无法接收上传');
}

export async function availableDisk(root: string, minBytes: number, minPercent: number): Promise<number> {
  const space = await statfs(root);
  return space.bavail * space.bsize - Math.max(minBytes, Math.ceil(space.blocks * space.bsize * minPercent / 100));
}

export async function hashFile(path: string): Promise<FileDigest> {
  const info = await lstat(path).catch(() => fail(503, 'STORAGE_UNAVAILABLE', '文件存储暂时不可用'));
  if (!info.isFile() || info.isSymbolicLink()) fail(503, 'STORAGE_UNAVAILABLE', '文件存储状态异常');
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    sha256.update(bytes);
    sha512.update(bytes);
  }
  return { size, sha256: sha256.digest('hex'), sha512: sha512.digest('base64') };
}

export async function writeStream(path: string, stream: Readable | AsyncIterable<Uint8Array>, size: number,
  revalidate: () => void = () => undefined): Promise<FileDigest> {
  const handle = await open(path, 'wx', 0o640);
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  let received = 0;
  let checkedAt = 0;
  let completed = false;
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += bytes.length;
      if (received > size) fail(422, 'SIZE_MISMATCH', '实际上传长度超过声明值');
      if (Date.now() - checkedAt >= 4000) { revalidate(); checkedAt = Date.now(); }
      sha256.update(bytes);
      sha512.update(bytes);
      let written = 0;
      while (written < bytes.length) written += (await handle.write(bytes, written, bytes.length - written)).bytesWritten;
    }
    if (received !== size) fail(422, 'SIZE_MISMATCH', '上传长度与声明值不一致');
    revalidate();
    await handle.sync();
    completed = true;
    return { size: received, sha256: sha256.digest('hex'), sha512: sha512.digest('base64') };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOSPC') fail(507, 'INSUFFICIENT_STORAGE', '磁盘空间不足，上传未提交');
    throw error;
  } finally {
    await handle.close();
    if (!completed) await unlink(path).catch(() => undefined);
  }
}

export async function commitExclusive(root: string, staged: string, digest: FileDigest): Promise<string> {
  const key = blobKey(digest.sha256);
  const target = blobPath(root, digest.sha256);
  await safeDirectory(join(root, 'blobs', digest.sha256.slice(0, 2)));
  await safeDirectory(dirname(target));
  await chmod(staged, 0o640);
  try { await link(staged, target); }
  catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
    const existing = await hashFile(target);
    if (existing.size !== digest.size || existing.sha256 !== digest.sha256) fail(503, 'STORAGE_UNAVAILABLE', '已存在的文件内容异常');
  }
  await syncDirectory(dirname(target));
  await syncDirectory(dirname(dirname(target)));
  await syncDirectory(join(root, 'blobs'));
  return key;
}

export async function discardFile(path: string): Promise<void> {
  try { await unlink(path); await syncDirectory(dirname(path)); }
  catch (error) { if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error; }
}
