import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { open } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { AppContext, Principal } from './context.js';
import { fail, send } from './http.js';
import { actorPayload, queueJob, registerJobHandler, validateJobActor, type JobPayload } from './jobs.js';
import { blobPath, hashFile, type FileDigest } from './storage.js';

interface AssetRow { id: string; object_key: string; blob_sha256: string; size_bytes: number; state: string; protected_until: number | null; created_at: number; node_id: string | null }
interface ItemRow { id: string; object_key: string; role: string; expected_size: number; expected_sha256: string; expected_sha512: string | null; required: number; asset_id: string | null }
interface BatchRow { id: string; external_revision: string; target_json: string; state: string; protected: number; metadata_json: string; created_at: number; updated_at: number }
interface ItemInput { objectKey: string; role: string; size: number; sha256: string; sha512?: string; required?: boolean }
interface BatchInput { revision: string; target: { edition: string; platform: string; arch?: string; version?: string }; items: ItemInput[] }
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[a-f0-9-]{36}$' } } };
const roles = ['ui-full', 'ui-delta', 'installer', 'app-zip', 'blockmap', 'manual-installer', 'historical-blockmap'];

export function validateObjectKey(ctx: AppContext, key: string, rawUrl?: string): void {
  const segments = key.split('/');
  if (segments.length !== 3 || !ctx.config.artifactEditions.includes(segments[0]!) || !ctx.config.artifactPlatforms.includes(segments[1]!) ||
    !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(exe|zip|dmg|blockmap)$/.test(segments[2]!) || segments[2]!.includes('..') || Buffer.byteLength(key) > 512) fail(400, 'INVALID_OBJECT_KEY', '制品路径不符合品牌、平台和文件名规则');
  if (rawUrl !== undefined && rawUrl !== `/${key}`) fail(400, 'INVALID_OBJECT_KEY', '制品 URL 必须使用规范路径且不能带查询参数');
}

const allowedKey = (actor: Principal, key: string): boolean => actor.kind === 'user' || actor.prefixes.some(prefix => key.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`));

export function insertAsset(ctx: AppContext, key: string, digest: FileDigest, ownerId: string, nodeId?: string, batchId?: string): string {
  if (ctx.db.prepare('SELECT id FROM public_assets WHERE object_key=?').get(key)) fail(412, 'KEY_EXISTS', '公开路径已被占用');
  if (batchId) {
    const item = ctx.db.prepare('SELECT * FROM release_items WHERE batch_id=? AND object_key=?').get(batchId, key) as ItemRow | undefined;
    if (!item) fail(409, 'INVALID_ARTIFACT', '该路径不属于选定批次');
    if (item.expected_size !== digest.size || item.expected_sha256 !== digest.sha256 || (item.expected_sha512 && item.expected_sha512 !== digest.sha512)) fail(422, 'HASH_MISMATCH', '制品与批次预期摘要或大小不一致');
  }
  const id = randomUUID();
  ctx.db.prepare("INSERT INTO public_assets(id,object_key,blob_sha256,node_id,size_bytes,state,created_by,created_at) VALUES (?,?,?,?,?,'ready',?,?)")
    .run(id, key, digest.sha256, nodeId ?? null, digest.size, ownerId, Date.now());
  ctx.db.prepare('UPDATE release_items SET asset_id=? WHERE object_key=? AND expected_size=? AND expected_sha256=? AND (expected_sha512 IS NULL OR expected_sha512=?)')
    .run(id, key, digest.size, digest.sha256, digest.sha512);
  return id;
}

function assetView(ctx: AppContext, asset: AssetRow): unknown {
  return { id: asset.id, objectKey: asset.object_key, sha256: asset.blob_sha256, size: asset.size_bytes, state: asset.state,
    nodeId: asset.node_id, protectedUntil: asset.protected_until ? new Date(asset.protected_until).toISOString() : null,
    publicUrl: `${ctx.config.downloadOrigin}/${asset.object_key}`, createdAt: new Date(asset.created_at).toISOString() };
}

function batchItems(ctx: AppContext, id: string): ItemRow[] { return ctx.db.prepare('SELECT * FROM release_items WHERE batch_id=? ORDER BY object_key').all(id) as ItemRow[]; }

function batchView(ctx: AppContext, row: BatchRow, actor: Principal): unknown {
  const items = batchItems(ctx, row.id).filter(item => allowedKey(actor, item.object_key));
  return { id: row.id, revision: row.external_revision, externalRevision: row.external_revision, target: JSON.parse(row.target_json), state: row.state,
    protected: Boolean(row.protected), createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
    items: items.map(item => {
      const asset = ctx.db.prepare('SELECT * FROM public_assets WHERE object_key=?').get(item.object_key) as AssetRow | undefined;
      const matched = asset?.state === 'ready' && asset.size_bytes === item.expected_size && asset.blob_sha256 === item.expected_sha256;
      return { objectKey: item.object_key, role: item.role, size: item.expected_size, sha256: item.expected_sha256, sha512: item.expected_sha512,
        required: Boolean(item.required), assetId: asset?.id ?? null, state: matched ? 'stored' : asset ? 'mismatch' : 'missing',
        publicUrl: `${ctx.config.downloadOrigin}/${item.object_key}` };
    }) };
}

function getBatch(ctx: AppContext, id: string, actor: Principal): BatchRow {
  const row = ctx.db.prepare('SELECT * FROM release_batches WHERE id=?').get(id) as BatchRow | undefined;
  if (!row) fail(404, 'NOT_FOUND', '制品批次不存在');
  if (!batchItems(ctx, id).every(item => allowedKey(actor, item.object_key))) fail(403, 'FORBIDDEN', '批次包含未授权路径');
  return row;
}

function assertUnprotected(ctx: AppContext, asset: AssetRow): void {
  if ((asset.protected_until ?? 0) > Date.now() || ctx.db.prepare(`SELECT i.id FROM release_items i JOIN release_batches b ON b.id=i.batch_id
    WHERE i.object_key=? AND b.protected=1 LIMIT 1`).get(asset.object_key)) fail(409, 'FILE_REFERENCED', '该制品被受保护批次引用，请先解除保护');
}

// Expands any valid IPv6 form (compressed, fully expanded, or with a dotted IPv4 tail) to eight hextets
// so range checks cannot be bypassed by a different textual representation of the same address.
function ipv6Hextets(address: string): number[] | null {
  let value = address.toLowerCase();
  const dotted = /:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (dotted) {
    const parts = (dotted[1] ?? '').split('.').map(Number);
    if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    const [a = 0, b = 0, c = 0, d = 0] = parts;
    value = `${value.slice(0, -dotted[1]!.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = value.split('::');
  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const values = part.split(':').map(group => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
    return values.some(Number.isNaN) ? null : values;
  };
  const headGroups = parse(head); const tailGroups = tail === undefined ? [] : parse(tail);
  if (!headGroups || !tailGroups) return null;
  if (tail === undefined) return headGroups.length === 8 ? headGroups : null;
  const fill = 8 - headGroups.length - tailGroups.length;
  if (fill < 1) return null;
  return [...headGroups, ...new Array<number>(fill).fill(0), ...tailGroups];
}

export function privateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const bytes = address.split('.').map(Number);
    return bytes[0] === 0 || bytes[0] === 10 || bytes[0] === 127 || bytes[0]! >= 224 || (bytes[0] === 169 && bytes[1] === 254) ||
      (bytes[0] === 172 && bytes[1]! >= 16 && bytes[1]! <= 31) || (bytes[0] === 192 && bytes[1] === 168) ||
      (bytes[0] === 100 && bytes[1]! >= 64 && bytes[1]! <= 127) || (bytes[0] === 198 && [18, 19].includes(bytes[1]!)) ||
      (bytes[0] === 192 && bytes[1] === 0) || (bytes[0] === 198 && bytes[1] === 51 && bytes[2] === 100) ||
      (bytes[0] === 203 && bytes[1] === 0 && bytes[2] === 113);
  }
  if (family !== 6) return true;
  const hextets = ipv6Hextets(address);
  if (!hextets) return true;
  const first = hextets[0] ?? 0;
  // ::ffff:a.b.c.d (IPv4-mapped) and ::a.b.c.d (IPv4-compatible, except :: and ::1) are judged as IPv4.
  const mapped = hextets.slice(0, 5).every(part => part === 0) && hextets[5] === 0xffff;
  const compatible = hextets.slice(0, 6).every(part => part === 0) && !(hextets[6] === 0 && (hextets[7] === 0 || hextets[7] === 1));
  if (mapped || compatible) {
    const low = hextets[6] ?? 0; const high = hextets[7] ?? 0;
    return privateAddress([low >> 8, low & 0xff, high >> 8, high & 0xff].join('.'));
  }
  return hextets.every(part => part === 0) || (hextets.slice(0, 7).every(part => part === 0) && hextets[7] === 1) ||
    (first & 0xff00) === 0xfe00 || (first & 0xff00) === 0xff00 || (first & 0xfe00) === 0xfc00 ||
    (first === 0x2001 && hextets[1] === 0x0db8);
}

async function verifyPublic(ctx: AppContext, item: ItemRow, mode: string, verificationNonce: string): Promise<void> {
  const origin = new URL(ctx.config.downloadOrigin);
  if (origin.protocol !== 'https:' || origin.username || origin.password) fail(400, 'INVALID_SOURCE', '公开校验需要预配置的 HTTPS 下载来源');
  const addresses = await lookup(origin.hostname, { all: true });
  if (!addresses.length || addresses.some(entry => privateAddress(entry.address))) fail(400, 'INVALID_SOURCE', '公开校验来源不能解析到私网或保留地址');
  const address = addresses[0]!;
  const expectedSize = mode === 'range' ? 1 : item.expected_size;
  const sha256 = createHash('sha256');
  const sha512 = createHash('sha512');
  const first = Buffer.alloc(1);
  let count = 0;
  await new Promise<void>((resolve, reject) => {
    const outgoing = httpsRequest(new URL(`/${item.object_key}`, origin), { method: 'GET', family: address.family,
      headers: { 'X-Cloud-Drive-Verification': verificationNonce, ...(mode === 'range' ? { Range: 'bytes=0-0' } : {}) },
      lookup: (_hostname, _options, callback) => callback(null, address.address, address.family), timeout: 60000 }, response => {
      const consume = async (): Promise<void> => {
        if (response.statusCode !== (mode === 'range' ? 206 : 200) || response.headers['content-length'] !== String(expectedSize) ||
          (mode === 'range' && response.headers['content-range'] !== `bytes 0-0/${item.expected_size}`) || response.headers['content-encoding']) fail(422, 'PUBLIC_VERIFY_FAILED', '公开 URL 状态、长度或 Range 不符合协议');
        for await (const chunk of response) {
          const bytes = chunk as Buffer;
          count += bytes.length;
          if (count > expectedSize) fail(422, 'SIZE_MISMATCH', '公开回读超过预期长度');
          if (mode === 'range' && bytes.length) first[0] = bytes[0]!;
          sha256.update(bytes); sha512.update(bytes);
        }
        if (count !== expectedSize) fail(422, 'SIZE_MISMATCH', '公开回读长度不匹配');
        if (mode === 'range') {
          const file = await open(blobPath(ctx.config.dataRoot, item.expected_sha256), 'r');
          const byte = Buffer.alloc(1);
          try { await file.read(byte, 0, 1, 0); } finally { await file.close(); }
          if (!byte.equals(first)) fail(422, 'HASH_MISMATCH', 'Range 回读字节不匹配');
          return;
        }
        if (sha256.digest('hex') !== item.expected_sha256 || (item.expected_sha512 && sha512.digest('base64') !== item.expected_sha512)) fail(422, 'HASH_MISMATCH', '完整公开回读摘要不匹配');
      };
      void consume().then(resolve).catch(error => { response.destroy(); reject(error); });
    });
    outgoing.once('timeout', () => { outgoing.destroy(new Error('Public verification timed out')); });
    outgoing.once('error', reject);
    outgoing.end();
  });
}

async function verifyBatch(ctx: AppContext, payload: JobPayload, runId: string): Promise<unknown> {
  if (!payload.batchId) fail(400, 'INVALID_REQUEST', '任务缺少批次');
  const id = payload.batchId;
  const items = batchItems(ctx, id);
  const results: { objectKey: string; localVerified: boolean; publicVerified: boolean }[] = [];
  const verificationNonce = randomBytes(32).toString('base64url');
  const nonceKey = `verification:${createHash('sha256').update(verificationNonce).digest('hex')}`;
  if (payload.mode !== 'local') ctx.db.prepare('INSERT INTO settings(key,value_json,updated_at) VALUES (?,?,?)')
    .run(nonceKey, JSON.stringify({ jobId: runId, batchId: id, expiresAt: Date.now() + 86400000 }), Date.now());
  try {
    for (const item of items) {
      validateJobActor(ctx, payload, 'artifact:write', item.object_key);
      const asset = ctx.db.prepare('SELECT * FROM public_assets WHERE object_key=?').get(item.object_key) as AssetRow | undefined;
      if (!asset && !item.required) continue;
      if (!asset || asset.state !== 'ready') fail(409, 'MISSING_ARTIFACT', '必需制品缺失或已退役');
      const digest = await hashFile(blobPath(ctx.config.dataRoot, asset.blob_sha256));
      if (digest.sha256 !== item.expected_sha256 || digest.size !== item.expected_size || (item.expected_sha512 && digest.sha512 !== item.expected_sha512)) fail(422, 'HASH_MISMATCH', '制品本地摘要不匹配');
      validateJobActor(ctx, payload, 'artifact:write', item.object_key);
      if (payload.mode !== 'local') await verifyPublic(ctx, item, payload.mode ?? 'range', verificationNonce);
      results.push({ objectKey: item.object_key, localVerified: true, publicVerified: payload.mode !== 'local' });
      ctx.db.prepare('UPDATE release_items SET asset_id=? WHERE id=?').run(asset.id, item.id);
    }
    const state = payload.mode === 'local' ? 'draft' : 'ready';
    ctx.db.prepare('UPDATE release_batches SET state=?,updated_at=? WHERE id=?').run(state, Date.now(), id);
    return { runId, batchId: id, mode: payload.mode, source: payload.mode === 'local' ? 'local' : ctx.config.downloadOrigin,
      state, items: results, verifiedAt: new Date().toISOString() };
  } catch (error) { ctx.db.prepare("UPDATE release_batches SET state='failed',updated_at=? WHERE id=?").run(Date.now(), id); throw error; }
  finally { ctx.db.prepare('DELETE FROM settings WHERE key=?').run(nonceKey); }
}

export async function registerArtifacts(app: FastifyInstance, ctx: AppContext): Promise<void> {
  registerJobHandler(ctx, 'verify', async (job, payload) => verifyBatch(ctx, payload, job.id));
  app.post<{ Body: BatchInput }>('/api/v1/artifacts/batches', { schema: { body: { type: 'object', additionalProperties: false, required: ['revision', 'target', 'items'], properties: {
    revision: { type: 'string', minLength: 1, maxLength: 100 }, target: { type: 'object', additionalProperties: false, required: ['edition', 'platform'], properties: { edition: { type: 'string', enum: ctx.config.artifactEditions }, platform: { type: 'string', enum: ctx.config.artifactPlatforms }, arch: { type: 'string', maxLength: 32 }, version: { type: 'string', maxLength: 100 } } },
    items: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', additionalProperties: false, required: ['objectKey', 'role', 'size', 'sha256'], properties: {
      objectKey: { type: 'string', maxLength: 512 }, role: { type: 'string', enum: roles }, size: { type: 'integer', minimum: 1, maximum: ctx.config.maxUploadBytes },
      sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' }, sha512: { type: 'string', pattern: '^[A-Za-z0-9+/]{86}==$' }, required: { type: 'boolean' } } } } } } } }, async (request, reply) => {
    const actor = ctx.auth(request, 'artifact:write');
    const input = request.body;
    const keys = input.items.map(item => item.objectKey);
    if (new Set(keys).size !== keys.length || !input.items.some(item => item.required !== false)) fail(400, 'INVALID_ARTIFACT', '批次必须有必需文件，且路径不能重复');
    for (const item of input.items) {
      validateObjectKey(ctx, item.objectKey);
      ctx.auth(request, 'artifact:write', item.objectKey);
      if (!item.objectKey.startsWith(`${input.target.edition}/${input.target.platform}/`)) fail(400, 'INVALID_ARTIFACT', '文件路径与批次品牌平台不一致');
      if (['installer', 'app-zip'].includes(item.role) && !input.items.some(companion => companion.objectKey === `${item.objectKey}.blockmap` && companion.required !== false)) fail(400, 'MISSING_BLOCKMAP', '桌面更新必须包含对应的必需 blockmap');
    }
    const id = randomUUID();
    ctx.db.transaction(() => {
      ctx.db.prepare("INSERT INTO release_batches(id,external_revision,target_json,state,protected,metadata_json,created_by,created_at,updated_at) VALUES (?,?,?,'draft',1,'{}',?,?,?)")
        .run(id, input.revision, JSON.stringify(input.target), actor.id, Date.now(), Date.now());
      for (const item of input.items) ctx.db.prepare('INSERT INTO release_items(id,batch_id,object_key,role,required,expected_size,expected_sha256,expected_sha512) VALUES (?,?,?,?,?,?,?,?)')
        .run(randomUUID(), id, item.objectKey, item.role, item.required === false ? 0 : 1, item.size, item.sha256, item.sha512 ?? null);
    }).immediate();
    ctx.audit(actor, 'batch.create', 'batch', id, request.id);
    return send(request, reply, batchView(ctx, getBatch(ctx, id, actor), actor), 201);
  });
  app.get('/api/v1/artifacts/batches', async (request, reply) => {
    const actor = ctx.auth(request, 'artifact:read');
    const rows = ctx.db.prepare('SELECT * FROM release_batches ORDER BY created_at DESC,id LIMIT 200').all() as BatchRow[];
    return send(request, reply, { items: rows.filter(row => batchItems(ctx, row.id).every(item => allowedKey(actor, item.object_key))).map(row => batchView(ctx, row, actor)) });
  });
  app.get<{ Params: { id: string } }>('/api/v1/artifacts/batches/:id', { schema: { params: idParams } }, async (request, reply) => {
    const actor = ctx.auth(request, 'artifact:read');
    return send(request, reply, batchView(ctx, getBatch(ctx, request.params.id, actor), actor));
  });
  app.post<{ Params: { id: string }; Body: { mode?: 'local' | 'range' | 'full' } }>('/api/v1/artifacts/batches/:id/verify', { schema: { params: idParams, body: { type: 'object', additionalProperties: false, properties: { mode: { type: 'string', enum: ['local', 'range', 'full'] } } } } }, async (request, reply) => {
    const actor = ctx.auth(request, 'artifact:write');
    const row = getBatch(ctx, request.params.id, actor);
    const mode = request.body?.mode ?? 'local';
    const pending = ctx.db.prepare("SELECT id FROM jobs WHERE type='verify' AND state IN ('queued','running') AND json_extract(payload_json,'$.batchId')=?").get(row.id) as { id: string } | undefined;
    if (pending) return send(request, reply, { jobId: pending.id, batchId: row.id }, 202);
    const jobId = ctx.db.transaction(() => {
      ctx.db.prepare("UPDATE release_batches SET state='validating',updated_at=? WHERE id=?").run(Date.now(), row.id);
      return queueJob(ctx, 'verify', `verify:${row.id}:${randomUUID()}`, { ...actorPayload(ctx, actor), batchId: row.id, mode });
    }).immediate();
    ctx.audit(actor, 'batch.verify', 'batch', row.id, request.id, { mode, runId: jobId, source: mode === 'local' ? 'local' : ctx.config.downloadOrigin });
    return send(request, reply, { jobId, batchId: row.id, mode, estimatedBytes: mode === 'local' ? 0 : batchItems(ctx, row.id).reduce((size, item) => size + (mode === 'range' ? 1 : item.expected_size), 0) }, 202);
  });
  app.put<{ Params: { id: string }; Body: { protected: boolean; reason: string } }>('/api/v1/artifacts/batches/:id/protection', { schema: { params: idParams, body: { type: 'object', additionalProperties: false, required: ['protected', 'reason'], properties: { protected: { type: 'boolean' }, reason: { type: 'string', minLength: 1, maxLength: 500 } } } } }, async (request, reply) => {
    const actor = ctx.auth(request, 'admin');
    const row = getBatch(ctx, request.params.id, actor);
    ctx.db.prepare('UPDATE release_batches SET protected=?,updated_at=? WHERE id=?').run(request.body.protected ? 1 : 0, Date.now(), row.id);
    ctx.audit(actor, 'batch.protection', 'batch', row.id, request.id, request.body);
    return send(request, reply, { id: row.id, protected: request.body.protected });
  });
  app.get('/api/v1/artifacts/assets', async (request, reply) => {
    const actor = ctx.auth(request, 'artifact:read');
    const assets = ctx.db.prepare('SELECT * FROM public_assets ORDER BY created_at DESC,id LIMIT 200').all() as AssetRow[];
    return send(request, reply, { items: assets.filter(asset => allowedKey(actor, asset.object_key)).map(asset => assetView(ctx, asset)) });
  });
  app.post<{ Params: { id: string }; Body: { reason: string } }>('/api/v1/artifacts/assets/:id/retire', { schema: { params: idParams, body: { type: 'object', additionalProperties: false, required: ['reason'], properties: { reason: { type: 'string', minLength: 1, maxLength: 500 } } } } }, async (request, reply) => {
    const actor = ctx.auth(request, 'admin');
    const asset = ctx.db.prepare('SELECT * FROM public_assets WHERE id=?').get(request.params.id) as AssetRow | undefined;
    if (!asset) fail(404, 'NOT_FOUND', '制品不存在');
    ctx.db.transaction(() => {
      assertUnprotected(ctx, asset);
      ctx.db.prepare("UPDATE public_assets SET state='retired',retired_at=? WHERE id=?").run(Date.now(), asset.id);
      ctx.db.prepare("UPDATE release_batches SET state='draft',updated_at=? WHERE id IN (SELECT batch_id FROM release_items WHERE object_key=?)").run(Date.now(), asset.object_key);
    }).immediate();
    ctx.audit(actor, 'asset.retire', 'asset', asset.id, request.id, request.body);
    return send(request, reply, { id: asset.id, state: 'retired' });
  });
  app.post<{ Params: { id: string } }>('/api/v1/artifacts/assets/:id/restore', { schema: { params: idParams } }, async (request, reply) => {
    const actor = ctx.auth(request, 'admin');
    const asset = ctx.db.prepare('SELECT * FROM public_assets WHERE id=?').get(request.params.id) as AssetRow | undefined;
    if (!asset) fail(404, 'NOT_FOUND', '制品不存在');
    const digest = await hashFile(blobPath(ctx.config.dataRoot, asset.blob_sha256));
    if (digest.size !== asset.size_bytes || digest.sha256 !== asset.blob_sha256) fail(422, 'HASH_MISMATCH', '恢复文件与原绑定不一致');
    ctx.auth(request, 'admin');
    ctx.db.transaction(() => {
      ctx.db.prepare("UPDATE blobs SET state='ready',gc_after=NULL WHERE sha256=?").run(asset.blob_sha256);
      ctx.db.prepare("UPDATE public_assets SET state='ready',retired_at=NULL WHERE id=?").run(asset.id);
    }).immediate();
    ctx.audit(actor, 'asset.restore', 'asset', asset.id, request.id);
    return send(request, reply, { id: asset.id, state: 'ready' });
  });
}
