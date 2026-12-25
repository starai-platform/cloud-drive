import { lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from './context.js';
import { fail } from './http.js';
import { blobKey, blobPath } from './storage.js';
import { validateObjectKey } from './artifacts.js';
import { registerWorkspaceDownloads } from './workspaces/downloads.js';

export async function sendBlob(request: FastifyRequest, reply: FastifyReply, ctx: AppContext, sha256: string, filename: string, isPublic: boolean): Promise<FastifyReply> {
  const blob = ctx.db.prepare('SELECT size_bytes,state FROM blobs WHERE sha256=?').get(sha256) as { size_bytes: number; state: string } | undefined;
  if (!blob || blob.state !== 'ready') fail(503, 'STORAGE_UNAVAILABLE', '文件暂时不可用');
  const info = await lstat(blobPath(ctx.config.dataRoot, sha256)).catch(() => undefined);
  if (!info?.isFile() || info.isSymbolicLink() || info.size !== blob.size_bytes) fail(503, 'STORAGE_UNAVAILABLE', '文件暂时不可用');
  const encodedName = encodeURIComponent(filename).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return reply.header('X-Accel-Redirect', `/_blob/${blobKey(sha256)}`).header('Content-Type', 'application/octet-stream')
    .header('Content-Disposition', `attachment; filename="download"; filename*=UTF-8''${encodedName}`)
    .header('Cache-Control', isPublic ? 'public, max-age=86400, immutable' : 'private, no-store')
    .header('X-Content-Type-Options', 'nosniff').send();
}

export async function registerDownloads(app: FastifyInstance, ctx: AppContext): Promise<void> {
  await registerWorkspaceDownloads(app,ctx);
  app.route({ method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], url: '/_blob/*', handler: async () => fail(404, 'NOT_FOUND', '资源不存在') });
  app.get<{ Params: { '*': string } }>('/*', async (request, reply) => {
    if (request.url.startsWith('/api/v1/')) fail(404, 'NOT_FOUND', '资源不存在');
    const key = request.params['*'];
    validateObjectKey(ctx, key, request.raw.url);
    const asset = ctx.db.prepare('SELECT blob_sha256,state FROM public_assets WHERE object_key=?').get(key) as { blob_sha256: string; state: string } | undefined;
    if (!asset) fail(404, 'NOT_FOUND', '文件不存在');
    if (asset.state === 'retired') fail(410, 'KEY_RETIRED', '该制品已退役');
    const nonce = request.headers['x-cloud-drive-verification'];
    if (typeof nonce === 'string' && /^[A-Za-z0-9_-]{43}$/.test(nonce)) {
      const key = `verification:${createHash('sha256').update(nonce).digest('hex')}`;
      const row = ctx.db.prepare('SELECT value_json FROM settings WHERE key=?').get(key) as { value_json: string } | undefined;
      if (row) {
        const value: unknown = JSON.parse(row.value_json);
        if (value && typeof value === 'object' && 'expiresAt' in value && typeof value.expiresAt === 'number' && value.expiresAt > Date.now()) reply.header('X-Cloud-Drive-Traffic-Class', 'verification');
      }
    }
    return sendBlob(request, reply, ctx, asset.blob_sha256, key.split('/')[2]!, true);
  });
  app.route({ method: ['POST', 'PATCH', 'DELETE', 'OPTIONS'], url: '/*', handler: async (request, reply) => {
    if (request.url.startsWith('/api/v1/')) fail(404, 'NOT_FOUND', '资源不存在');
    validateObjectKey(ctx, request.url.slice(1), request.raw.url);
    reply.header('Allow', 'GET, HEAD, PUT');
    fail(405, 'METHOD_NOT_ALLOWED', '该公开路径不支持此方法');
  } });
}
