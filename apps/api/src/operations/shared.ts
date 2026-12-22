import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface Digest { size: number; sha256: string }

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

export const storageKey = (hash: string): string => {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid blob digest');
  return `${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`;
};

export const blobFile = (root: string, hash: string): string => resolve(root, 'blobs', storageKey(hash));

export async function digestFile(path: string): Promise<Digest> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('Expected a regular file');
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    hash.update(bytes);
  }
  return { size, sha256: hash.digest('hex') };
}

export async function syncFile(path: string): Promise<void> {
  const handle = await open(path, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

export const errorCode = (error: unknown): string | undefined =>
  isRecord(error) && typeof error.code === 'string' ? error.code : undefined;

export const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
