import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, readdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext, Principal } from './context.js';
import { fail, send } from './http.js';
import { actorPayload, queueJob, registerJobHandler, validateJobActor, type JobPayload } from './jobs.js';
import { availableDisk, checkDisk, commitExclusive, discardFile, hashFile, isSha256, stagingPath, syncDirectory, writeStream, type FileDigest } from './storage.js';
import { validateObjectKey, insertAsset } from './artifacts.js';
import { nodePath, assertNodeUnlocked, assertPathLength, authorizeNode } from './files/shared.js';
import { assertNodeWorkspace, getWorkspace, nodeWorkspaceId, workspaceIdValue } from './workspaces/shared.js';

interface FileTarget { kind: 'file'; parentId: string; name: string; workspaceId?: string }
interface FileTargetInput { kind: 'file'; parentId?: string; name: string; workspaceId?: string }
interface ArtifactTarget { kind: 'artifact'; objectKey: string; batchId?: string }
interface RawTarget { kind: 'raw-artifact'; objectKey: string }
type Target = FileTarget | ArtifactTarget | RawTarget;
interface UploadRow {
  id: string; owner_id: string; api_token_id: string | null; state: string; target_json: string;
  expected_size: number; expected_sha256: string | null; chunk_size: number; part_count: number;
  receipt_json: string | null; created_at: number; expires_at: number;
}
interface PartRow { part_index: number; sha256: string; size_bytes: number }
interface UploadInput { target: FileTargetInput | ArtifactTarget; size: number; sha256?: string }
interface Receipt { nodeId?: string; assetId?: string; workspaceId?: string; size: number; sha256: string; publicUrl?: string }
interface CreationKey { actorId: string; key: string; digest: string }
const activeStates = ['created', 'uploading'];
const activeStages = new WeakMap<AppContext, Set<string>>();
const uploadStreams = new WeakMap<AppContext, Map<string, number>>();
const uuidPattern = '^[a-f0-9-]{36}$';
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: uuidPattern } } };

function newStage(ctx: AppContext): string {
  const path = stagingPath(ctx.config.dataRoot);
  const stages = activeStages.get(ctx) ?? new Set<string>();
  stages.add(path); activeStages.set(ctx, stages);
  return path;
}
async function discardStage(ctx: AppContext, path: string): Promise<void> {
  try { await discardFile(path); } finally { activeStages.get(ctx)?.delete(path); }
}

const nameValue = (name: string): string => {
  const value = name.normalize('NFC');
  if (!value.trim() || value === '.' || value === '..' || /[\\/\u0000-\u001f\u007f]/u.test(value) || Buffer.byteLength(value) > 180) fail(400, 'INVALID_NAME', '文件名无效');
  return value;
};

function fileParent(ctx: AppContext, target: FileTarget): void {
  assertNodeUnlocked(ctx,target.parentId);
  nameValue(target.name);
  const parent = ctx.db.prepare("SELECT kind,deleted_at FROM nodes WHERE id=?").get(target.parentId) as { kind: string; deleted_at: number | null } | undefined;
  if (!parent || parent.kind !== 'folder' || parent.deleted_at) fail(409, 'INVALID_PARENT', '目标文件夹不可用');
  if (target.workspaceId) assertNodeWorkspace(ctx, target.parentId, target.workspaceId);
  assertPathLength(ctx, target.parentId, target.name);
  if (ctx.db.prepare('SELECT id FROM nodes WHERE parent_id=? AND name_key=? AND deleted_at IS NULL').get(target.parentId, nameValue(target.name).toLowerCase())) fail(409, 'NAME_CONFLICT', '目标目录已有同名文件');
}

function normalizeFileTarget(ctx: AppContext, input: FileTargetInput): FileTarget {
  const declaredWorkspace = workspaceIdValue(input.workspaceId);
  const parentId = input.parentId ?? getWorkspace(ctx, declaredWorkspace).root_id;
  const workspaceId = nodeWorkspaceId(ctx, parentId);
  if (declaredWorkspace) assertNodeWorkspace(ctx, parentId, declaredWorkspace);
  return { kind: 'file', parentId, name: input.name, workspaceId };
}

function validateFileJobWorkspace(ctx: AppContext, target: Target, payload: JobPayload): void {
  if (target.kind !== 'file') return;
  if (target.workspaceId) assertNodeWorkspace(ctx, target.parentId, target.workspaceId);
  if (payload.tokenId && nodeWorkspaceId(ctx, target.parentId) !== 'default') fail(403, 'FORBIDDEN', '现有文件令牌只允许访问默认空间');
}

function targetScope(target: Target): string { return target.kind === 'file' ? 'file:write' : 'artifact:write'; }
function targetKey(ctx: AppContext, target: Target): string { return target.kind === 'file' ? [nodePath(ctx, target.parentId), target.name].filter(Boolean).join('/') : target.objectKey; }

function getUpload(ctx: AppContext, request: FastifyRequest, id: string): { row: UploadRow; actor: Principal; target: Target } {
  const row = ctx.db.prepare('SELECT * FROM upload_sessions WHERE id=?').get(id) as UploadRow | undefined;
  if (!row) fail(404, 'NOT_FOUND', '上传会话不存在');
  const target: Target = JSON.parse(row.target_json);
  const actor = ctx.auth(request, targetScope(target), targetKey(ctx, target));
  if (target.kind === 'file') authorizeNode(ctx, actor, target.parentId);
  if (!(actor.kind === 'user' && actor.role === 'admin') && (row.owner_id !== actor.id || (actor.kind === 'token' && row.api_token_id !== actor.tokenId))) fail(403, 'FORBIDDEN', '不能访问其他账号的上传');
  if (row.state === 'expired' || (row.expires_at <= Date.now() && row.state !== 'completed')) {
    ctx.db.prepare("UPDATE upload_sessions SET state='expired',reserved_bytes=0,updated_at=? WHERE id=? AND state IN ('created','uploading')").run(Date.now(), row.id);
    fail(410, 'UPLOAD_EXPIRED', '上传会话已过期');
  }
  return { row, actor, target };
}

function describeUpload(ctx: AppContext, row: UploadRow): unknown {
  const parts = ctx.db.prepare('SELECT part_index,sha256,size_bytes FROM upload_parts WHERE session_id=? ORDER BY part_index').all(row.id) as PartRow[];
  return { id: row.id, state: row.state, target: JSON.parse(row.target_json), size: row.expected_size, sha256: row.expected_sha256,
    chunkSize: row.chunk_size, partCount: row.part_count, maxConcurrency: ctx.config.uploadPartConcurrency,
    expiresAt: new Date(row.expires_at).toISOString(), receivedParts: parts.map(part => ({ index: part.part_index, sha256: part.sha256, size: part.size_bytes })),
    receipt: row.receipt_json ? JSON.parse(row.receipt_json) : null };
}

async function reserveUpload(ctx: AppContext, actor: Principal, target: Target, size: number, sha256: string | undefined, raw = false, creationKey?: CreationKey): Promise<UploadRow> {
  const capacity = await availableDisk(ctx.config.dataRoot, ctx.config.minFreeDiskBytes, ctx.config.minFreeDiskPercent);
  const id = randomUUID();
  const now = Date.now();
  const resultId = ctx.db.transaction(() => {
    if (creationKey) {
      const previous = ctx.db.prepare('SELECT request_sha256,receipt_json FROM idempotency_records WHERE actor_id=? AND route=? AND idempotency_key=? AND expires_at>?')
        .get(creationKey.actorId, '/uploads', creationKey.key, now) as { request_sha256: string; receipt_json: string | null } | undefined;
      if (previous) {
        if (previous.request_sha256 !== creationKey.digest) fail(409, 'IDEMPOTENCY_CONFLICT', '幂等键已用于不同的上传请求');
        const receipt: { uploadId: string } = JSON.parse(previous.receipt_json ?? '{}');
        return receipt.uploadId;
      }
    }
    const reserved = ctx.db.prepare('SELECT COALESCE(SUM(reserved_bytes),0) AS size FROM upload_sessions').get() as { size: number };
    if (reserved.size + size * (raw ? 1 : 2) > capacity) fail(507, 'INSUFFICIENT_STORAGE', '可预留磁盘空间不足');
    if (target.kind === 'file') fileParent(ctx, target);
    if (target.kind !== 'file' && ctx.db.prepare('SELECT id FROM public_assets WHERE object_key=?').get(target.objectKey)) fail(412, 'KEY_EXISTS', '公开路径已被占用');
    ctx.db.prepare(`INSERT INTO upload_sessions(id,owner_id,api_token_id,state,target_json,expected_size,expected_sha256,chunk_size,part_count,reserved_bytes,created_at,updated_at,expires_at)
      VALUES (?,?,?,'created',?,?,?,?,?,?,?,?,?)`).run(id, actor.id, actor.tokenId ?? null, JSON.stringify(target), size, sha256 ?? null,
      ctx.config.uploadPartBytes, Math.ceil(size / ctx.config.uploadPartBytes), size * (raw ? 1 : 2), now, now, now + ctx.config.uploadIdleTtlSeconds * 1000);
    if (creationKey) ctx.db.prepare(`INSERT INTO idempotency_records(actor_id,route,idempotency_key,request_sha256,state,receipt_json,expires_at) VALUES (?,'/uploads',?,?,'completed',?,?)
      ON CONFLICT(actor_id,route,idempotency_key) DO UPDATE SET request_sha256=excluded.request_sha256,receipt_json=excluded.receipt_json,state='completed',expires_at=excluded.expires_at`)
      .run(creationKey.actorId, creationKey.key, creationKey.digest, JSON.stringify({ uploadId: id }), now + 86400000);
    return id;
  }).immediate();
  return ctx.db.prepare('SELECT * FROM upload_sessions WHERE id=?').get(resultId) as UploadRow;
}

function refreshUpload(ctx: AppContext, row: UploadRow): void {
  const expiry = Math.min(Date.now() + ctx.config.uploadIdleTtlSeconds * 1000, row.created_at + ctx.config.uploadMaxTtlSeconds * 1000);
  ctx.db.prepare("UPDATE upload_sessions SET state='uploading',updated_at=?,expires_at=? WHERE id=? AND state IN ('created','uploading')").run(Date.now(), expiry, row.id);
}

async function cleanupParts(ctx: AppContext, row: UploadRow): Promise<void> {
  const directory = join(ctx.config.dataRoot, 'uploads', row.id);
  const names = await readdir(directory).catch(() => [] as string[]);
  for (const name of names.filter(name => /^[0-9]+\.part$/.test(name))) await discardFile(join(directory, name));
  ctx.db.prepare('DELETE FROM upload_parts WHERE session_id=?').run(row.id);
  await rmdir(join(ctx.config.dataRoot, 'uploads', row.id)).catch(() => undefined);
}

export async function cleanupExpiredUploads(ctx: AppContext): Promise<{ sessions: number; stagingFiles: number; orphanPartDirectories: number }> {
  const now = Date.now();
  const streams = uploadStreams.get(ctx);
  // Failed sessions keep their parts for a week so POST /complete can requeue assembly without re-uploading.
  const failedRetention = 7 * 86400000;
  const candidates = ctx.db.prepare(`SELECT * FROM upload_sessions WHERE
    (state IN ('created','uploading') AND expires_at<=?) OR state IN ('cancelled','expired') OR
    (state='failed' AND updated_at<=?) OR
    (state='completed' AND id IN (SELECT session_id FROM upload_parts)) ORDER BY updated_at,id LIMIT 100`).all(now, now - failedRetention) as UploadRow[];
  let sessions = 0;
  for (const row of candidates) {
    if (streams?.has(row.id)) continue;
    if (activeStates.includes(row.state)) ctx.db.prepare("UPDATE upload_sessions SET state='expired',reserved_bytes=0,updated_at=? WHERE id=? AND state IN ('created','uploading') AND expires_at<=?").run(now, row.id, now);
    await cleanupParts(ctx, row);
    // Do not refresh updated_at here: terminal rows are purged relative to when they actually ended.
    ctx.db.prepare('UPDATE upload_sessions SET reserved_bytes=0 WHERE id=? AND reserved_bytes<>0').run(row.id);
    sessions++;
  }
  let stagingFiles = 0;
  const stagingDirectory = join(ctx.config.dataRoot, 'staging');
  const stages = await readdir(stagingDirectory, { withFileTypes: true });
  for (const entry of stages) {
    if (!entry.isFile() || !/^[a-f0-9-]{36}\.part$/.test(entry.name)) continue;
    const path = join(stagingDirectory, entry.name);
    if (activeStages.get(ctx)?.has(path)) continue;
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile() || info.isSymbolicLink() || info.mtimeMs > now - 86400000) continue;
    await discardFile(path); stagingFiles++;
  }
  let orphanPartDirectories = 0;
  const uploadDirectory = join(ctx.config.dataRoot, 'uploads');
  for (const entry of await readdir(uploadDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name) || streams?.has(entry.name)) continue;
    if (ctx.db.prepare('SELECT id FROM upload_sessions WHERE id=?').get(entry.name)) continue;
    const path = join(uploadDirectory, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isDirectory() || info.isSymbolicLink() || info.mtimeMs > now - 86400000) continue;
    for (const filename of await readdir(path)) if (/^[0-9]+\.part$/.test(filename)) await discardFile(join(path, filename));
    await rmdir(path).catch(() => undefined); orphanPartDirectories++;
  }
  return { sessions, stagingFiles, orphanPartDirectories };
}

function artifactFolder(ctx: AppContext, key: string, actorId: string): string {
  const [edition, platform] = key.split('/');
  let parentId = 'root';
  for (const name of ['更新制品', edition!, platform!]) {
    const existing = ctx.db.prepare("SELECT id,kind FROM nodes WHERE workspace_id='default' AND parent_id=? AND name_key=? AND deleted_at IS NULL").get(parentId, name.toLowerCase()) as { id: string; kind: string } | undefined;
    if (existing) {
      if (existing.kind !== 'folder') fail(409, 'NAME_CONFLICT', '制品目录名称已被文件占用');
      parentId = existing.id;
      continue;
    }
    const id = randomUUID();
    ctx.db.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,created_by,created_at,updated_at) VALUES (?,?,'folder',?,?,?,?,?)")
      .run(id, parentId, name, name.toLowerCase(), actorId, Date.now(), Date.now());
    parentId = id;
  }
  return parentId;
}

function createNode(ctx: AppContext, target: FileTarget | ArtifactTarget, digest: FileDigest, actorId: string): string {
  const file = target.kind === 'file' ? target : { kind: 'file' as const, parentId: artifactFolder(ctx, target.objectKey, actorId), name: target.objectKey.split('/')[2]! };
  fileParent(ctx, file);
  const id = randomUUID();
  const name = nameValue(file.name);
  ctx.db.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,blob_sha256,workspace_id,media_type,created_by,created_at,updated_at) VALUES (?,?,'file',?,?,?,?,'application/octet-stream',?,?,?)")
    .run(id, file.parentId, name, name.toLowerCase(), digest.sha256, nodeWorkspaceId(ctx,file.parentId), actorId, Date.now(), Date.now());
  return id;
}

function publishUpload(ctx: AppContext, row: UploadRow, target: Target, digest: FileDigest, storageKey: string, payload: JobPayload): Receipt {
  return ctx.db.transaction(() => {
    const current = ctx.db.prepare('SELECT state,receipt_json FROM upload_sessions WHERE id=?').get(row.id) as { state: string; receipt_json: string | null };
    if (current.state === 'completed' && current.receipt_json) return JSON.parse(current.receipt_json) as Receipt;
    if (!['created', 'uploading', 'assembling', 'verifying'].includes(current.state)) fail(409, 'UPLOAD_BUSY', '上传已取消或失效');
    validateJobActor(ctx, payload, targetScope(target), targetKey(ctx, target));
    validateFileJobWorkspace(ctx, target, payload);
    ctx.db.prepare(`INSERT INTO blobs(sha256,sha512_base64,size_bytes,storage_key,state,created_at) VALUES (?,?,?,?,'ready',?)
      ON CONFLICT(sha256) DO UPDATE SET state='ready',gc_after=NULL,sha512_base64=excluded.sha512_base64`).run(digest.sha256, digest.sha512, digest.size, storageKey, Date.now());
    const nodeId = target.kind === 'raw-artifact' ? undefined : createNode(ctx, target, digest, row.owner_id);
    const assetId = target.kind === 'file' ? undefined : insertAsset(ctx, target.objectKey, digest, row.owner_id, nodeId, target.kind === 'artifact' ? target.batchId : undefined);
    const receipt: Receipt = { nodeId, assetId, size: digest.size, sha256: digest.sha256,
      ...(target.kind === 'file' ? { workspaceId: nodeWorkspaceId(ctx,target.parentId) } : {}),
      ...(target.kind !== 'file' ? { publicUrl: `${ctx.config.downloadOrigin}/${target.objectKey}` } : {}) };
    ctx.db.prepare("UPDATE upload_sessions SET state='completed',receipt_json=?,reserved_bytes=0,updated_at=? WHERE id=?").run(JSON.stringify(receipt), Date.now(), row.id);
    return receipt;
  }).immediate();
}

async function* partStream(ctx: AppContext, row: UploadRow): AsyncGenerator<Buffer> {
  const parts = ctx.db.prepare('SELECT part_index,sha256,size_bytes FROM upload_parts WHERE session_id=? ORDER BY part_index').all(row.id) as PartRow[];
  if (parts.length !== row.part_count) fail(409, 'MISSING_PARTS', '上传分片尚未完整');
  for (const [index, part] of parts.entries()) {
    if (part.part_index !== index) fail(409, 'MISSING_PARTS', '上传分片尚未完整');
    const path = join(ctx.config.dataRoot, 'uploads', row.id, `${index}.part`);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== part.size_bytes) fail(503, 'STORAGE_UNAVAILABLE', '分片存储异常');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) { hash.update(chunk); yield chunk as Buffer; }
    if (hash.digest('hex') !== part.sha256) fail(422, 'HASH_MISMATCH', '分片摘要不匹配');
  }
}

async function assemble(ctx: AppContext, payload: JobPayload): Promise<Receipt> {
  const row = ctx.db.prepare('SELECT * FROM upload_sessions WHERE id=?').get(payload.uploadId) as UploadRow | undefined;
  if (!row) fail(404, 'NOT_FOUND', '上传会话不存在');
  if (row.state === 'completed' && row.receipt_json) {
    await cleanupParts(ctx, row).catch(() => undefined);
    return JSON.parse(row.receipt_json) as Receipt;
  }
  const target: Target = JSON.parse(row.target_json);
  const staged = newStage(ctx);
  const revalidate = (): void => {
    validateJobActor(ctx, payload, targetScope(target), targetKey(ctx, target));
    validateFileJobWorkspace(ctx, target, payload);
    const current = ctx.db.prepare('SELECT state FROM upload_sessions WHERE id=?').get(row.id) as { state: string };
    if (!['assembling', 'verifying'].includes(current.state)) fail(409, 'UPLOAD_BUSY', '上传已取消或失效');
  };
  try {
    revalidate();
    await checkDisk(ctx.config.dataRoot, row.expected_size, ctx.config.minFreeDiskBytes, ctx.config.minFreeDiskPercent);
    const digest = await writeStream(staged, partStream(ctx, row), row.expected_size, revalidate);
    if (row.expected_sha256 && row.expected_sha256 !== digest.sha256) fail(422, 'HASH_MISMATCH', '完整文件摘要不匹配');
    ctx.db.prepare("UPDATE upload_sessions SET state='verifying',updated_at=? WHERE id=? AND state='assembling'").run(Date.now(), row.id);
    const key = await commitExclusive(ctx.config.dataRoot, staged, digest);
    revalidate();
    const receipt = publishUpload(ctx, row, target, digest, key, payload);
    await cleanupParts(ctx, row).catch(() => undefined);
    return receipt;
  } catch (error) {
    ctx.db.prepare("UPDATE upload_sessions SET state='failed',reserved_bytes=0,updated_at=? WHERE id=? AND state NOT IN ('completed','cancelled','expired')").run(Date.now(), row.id);
    throw error;
  } finally { await discardStage(ctx, staged).catch(() => undefined); }
}

function requestStream(request: FastifyRequest): Readable {
  if (!request.body || typeof request.body !== 'object' || !(Symbol.asyncIterator in request.body)) fail(415, 'UNSUPPORTED_MEDIA_TYPE', '请使用 application/octet-stream 原始字节流');
  return request.body as Readable;
}

function lengthHeader(request: FastifyRequest): number {
  const length = request.headers['content-length'];
  if (length === undefined) fail(411, 'LENGTH_REQUIRED', '必须提供 Content-Length');
  if (!/^(0|[1-9][0-9]*)$/.test(length) || !Number.isSafeInteger(Number(length))) fail(400, 'INVALID_LENGTH', 'Content-Length 无效');
  return Number(length);
}

export async function registerUploads(app: FastifyInstance, ctx: AppContext): Promise<void> {
  registerJobHandler(ctx, 'assemble', async (_job, payload) => assemble(ctx, payload));
  const streams = new Map<string, number>();
  uploadStreams.set(ctx, streams);
  const takeSlot = (id: string): (() => void) => {
    const global = [...streams.values()].reduce((sum, count) => sum + count, 0);
    if (global >= ctx.config.uploadGlobalConcurrency || (streams.get(id) ?? 0) >= ctx.config.uploadPartConcurrency) fail(409, 'UPLOAD_BUSY', '上传并发已满，请稍后重试', true);
    streams.set(id, (streams.get(id) ?? 0) + 1);
    return () => { const count = (streams.get(id) ?? 1) - 1; if (count) streams.set(id, count); else streams.delete(id); };
  };
  app.post<{ Body: UploadInput }>('/api/v1/uploads', { schema: { body: { type: 'object', additionalProperties: false, required: ['target', 'size'], properties: {
    size: { type: 'integer', minimum: 0, maximum: ctx.config.maxUploadBytes }, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    target: { oneOf: [ { type: 'object', additionalProperties: false, required: ['kind', 'name'], properties: { kind: { const: 'file' }, workspaceId: { type: 'string', maxLength: 100 }, parentId: { type: 'string', maxLength: 100 }, name: { type: 'string', minLength: 1, maxLength: 180 } } },
      { type: 'object', additionalProperties: false, required: ['kind', 'objectKey'], properties: { kind: { const: 'artifact' }, objectKey: { type: 'string', maxLength: 512 }, batchId: { type: 'string', pattern: uuidPattern } } } ] } } } } }, async (request, reply) => {
    const { target: inputTarget, size, sha256 } = request.body;
    const target = inputTarget.kind === 'file' ? normalizeFileTarget(ctx,inputTarget) : inputTarget;
    const actor = ctx.auth(request, targetScope(target), targetKey(ctx, target));
    if (target.kind === 'file') authorizeNode(ctx, actor, target.parentId);
    if (target.kind === 'artifact') {
      validateObjectKey(ctx, target.objectKey);
      if (!size || !sha256) fail(400, 'INVALID_ARTIFACT', '制品必须具有非零大小和完整 SHA-256');
      if (target.batchId && !ctx.db.prepare('SELECT id FROM release_batches WHERE id=?').get(target.batchId)) fail(404, 'NOT_FOUND', '制品批次不存在');
    }
    const key = request.headers['idempotency-key'];
    if (key !== undefined && (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(key))) fail(400, 'INVALID_REQUEST', '幂等键格式无效');
    const creationKey = typeof key === 'string' ? { actorId: actor.tokenId ?? actor.id, key, digest: createHash('sha256').update(JSON.stringify({ target:inputTarget, size, sha256 })).digest('hex') } : undefined;
    const row = await reserveUpload(ctx, actor, target, size, sha256, false, creationKey);
    ctx.audit(actor, 'upload.create', 'upload', row.id, request.id);
    return send(request, reply, describeUpload(ctx, row), 201);
  });
  app.get<{ Params: { id: string } }>('/api/v1/uploads/:id', { schema: { params: idParams } }, async (request, reply) => {
    const { row } = getUpload(ctx, request, request.params.id);
    return send(request, reply, describeUpload(ctx, row));
  });
  app.put<{ Params: { id: string; index: string } }>('/api/v1/uploads/:id/parts/:index', { schema: { params: { type: 'object', required: ['id', 'index'], properties: { id: { type: 'string', pattern: uuidPattern }, index: { type: 'string', pattern: '^(0|[1-9][0-9]{0,6})$' } } } } }, async (request, reply) => {
    const { row } = getUpload(ctx, request, request.params.id);
    if (!activeStates.includes(row.state)) fail(409, 'UPLOAD_BUSY', '上传会话不接受新分片');
    const index = Number(request.params.index);
    if (index >= row.part_count) fail(400, 'INVALID_PART', '分片索引越界');
    const expected = Math.min(row.chunk_size, row.expected_size - index * row.chunk_size);
    if (lengthHeader(request) !== expected) fail(422, 'SIZE_MISMATCH', '分片声明长度不正确');
    const hash = request.headers['x-part-sha256'];
    if (typeof hash !== 'string' || !isSha256(hash)) fail(400, 'INVALID_HASH', '必须提供有效的 X-Part-SHA256');
    const release = takeSlot(row.id);
    const staged = newStage(ctx);
    const directory = join(ctx.config.dataRoot, 'uploads', row.id);
    try {
      await checkDisk(ctx.config.dataRoot, expected, ctx.config.minFreeDiskBytes, ctx.config.minFreeDiskPercent);
      const digest = await writeStream(staged, requestStream(request), expected, () => {
        const current = getUpload(ctx, request, row.id).row;
        if (!activeStates.includes(current.state)) fail(409, 'UPLOAD_BUSY', '上传会话已关闭');
      });
      if (digest.sha256 !== hash) fail(422, 'HASH_MISMATCH', '分片摘要不匹配');
      const current = getUpload(ctx, request, row.id).row;
      if (!activeStates.includes(current.state)) fail(409, 'UPLOAD_BUSY', '上传会话不接受新分片');
      await mkdir(directory, { recursive: true, mode: 0o750 });
      if ((await lstat(directory)).isSymbolicLink()) fail(503, 'STORAGE_UNAVAILABLE', '分片目录不可用');
      const destination = join(directory, `${index}.part`);
      let first = true;
      try { await link(staged, destination); await syncDirectory(directory); }
      catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
        const previous = await hashFile(destination);
        if (previous.sha256 !== hash || previous.size !== expected) fail(409, 'PART_CONFLICT', '同一分片已有不同内容');
        first = false;
      }
      ctx.db.transaction(() => {
        const fresh = getUpload(ctx, request, row.id).row;
        if (!activeStates.includes(fresh.state)) fail(409, 'UPLOAD_BUSY', '上传会话已关闭');
        ctx.db.prepare('INSERT OR IGNORE INTO upload_parts(session_id,part_index,size_bytes,sha256,storage_key,created_at) VALUES (?,?,?,?,?,?)')
          .run(row.id, index, expected, hash, `${row.id}/${index}.part`, Date.now());
        refreshUpload(ctx, row);
      }).immediate();
      return send(request, reply, { index, sha256: hash, size: expected }, first ? 201 : 200);
    } finally {
      release(); await discardStage(ctx, staged).catch(() => undefined);
      const current = ctx.db.prepare('SELECT state FROM upload_sessions WHERE id=?').get(row.id) as { state: string } | undefined;
      if (current?.state === 'cancelled' && !streams.has(row.id)) await cleanupParts(ctx, row).catch(() => undefined);
    }
  });
  app.post<{ Params: { id: string } }>('/api/v1/uploads/:id/complete', { schema: { params: idParams } }, async (request, reply) => {
    const { row, actor } = getUpload(ctx, request, request.params.id);
    if (row.state === 'completed' && row.receipt_json) return send(request, reply, JSON.parse(row.receipt_json));
    if (!['created', 'uploading', 'assembling', 'verifying', 'failed'].includes(row.state)) fail(409, 'UPLOAD_BUSY', '上传会话无法完成');
    const count = ctx.db.prepare('SELECT COUNT(*) AS count FROM upload_parts WHERE session_id=?').get(row.id) as { count: number };
    if (count.count !== row.part_count) fail(409, 'MISSING_PARTS', '分片未全部上传');
    const key = `assemble:${row.id}`;
    const jobId = ctx.db.transaction(() => {
      const payload = { ...actorPayload(ctx, actor), uploadId: row.id };
      if (row.state === 'failed') {
        // Requeue the original failed assembly job instead of forcing every part to be uploaded again.
        const failed = ctx.db.prepare("SELECT id FROM jobs WHERE idempotency_key=? AND state='failed'").get(key) as { id: string } | undefined;
        if (failed) {
          ctx.db.prepare("UPDATE jobs SET state='queued',error_code=NULL,result_json=NULL,lease_until=NULL,payload_json=?,updated_at=? WHERE id=? AND state='failed'").run(JSON.stringify(payload), Date.now(), failed.id);
          ctx.db.prepare("UPDATE upload_sessions SET state='assembling',updated_at=? WHERE id=? AND state='failed'").run(Date.now(), row.id);
          return failed.id;
        }
      }
      ctx.db.prepare("UPDATE upload_sessions SET state='assembling',updated_at=? WHERE id=? AND state IN ('created','uploading','failed')").run(Date.now(), row.id);
      return queueJob(ctx, 'assemble', key, payload);
    }).immediate();
    return send(request, reply, { jobId, uploadId: row.id }, 202);
  });
  app.delete<{ Params: { id: string } }>('/api/v1/uploads/:id', { schema: { params: idParams } }, async (request, reply) => {
    const { row, actor } = getUpload(ctx, request, request.params.id);
    if (row.state === 'completed') return send(request, reply, { state: 'completed', receipt: JSON.parse(row.receipt_json ?? '{}') });
    ctx.db.transaction(() => {
      ctx.db.prepare("UPDATE upload_sessions SET state='cancelled',reserved_bytes=0,updated_at=? WHERE id=? AND state<>'completed'").run(Date.now(), row.id);
      ctx.db.prepare("UPDATE jobs SET state='cancelled',updated_at=? WHERE idempotency_key=? AND state IN ('queued','running')").run(Date.now(), `assemble:${row.id}`);
    }).immediate();
    if (!streams.has(row.id)) await cleanupParts(ctx, row).catch(() => undefined);
    ctx.audit(actor, 'upload.cancel', 'upload', row.id, request.id);
    return send(request, reply, { state: 'cancelled' });
  });
  app.put<{ Params: { '*': string } }>('/*', async (request, reply) => {
    if (request.url.startsWith('/api/v1/')) fail(404, 'NOT_FOUND', '资源不存在');
    const key = request.params['*'];
    validateObjectKey(ctx, key, request.raw.url);
    const actor = ctx.auth(request, 'artifact:write', key);
    if (actor.kind !== 'token') fail(401, 'UNAUTHENTICATED', '制品 PUT 必须使用 Bearer 服务令牌');
    if (request.headers['if-none-match'] !== '*') fail(428, 'PRECONDITION_REQUIRED', '必须提供 If-None-Match: *');
    const size = lengthHeader(request);
    if (!size || size > ctx.config.rawArtifactMaxBytes) fail(413, 'UPLOAD_TOO_LARGE', '制品大小超出允许范围');
    const release = takeSlot(`raw:${key}`);
    const staged = newStage(ctx);
    let row: UploadRow | undefined;
    try {
      const target: RawTarget = { kind: 'raw-artifact', objectKey: key };
      row = await reserveUpload(ctx, actor, target, size, undefined, true);
      const digest = await writeStream(staged, requestStream(request), size, () => { ctx.auth(request, 'artifact:write', key); });
      const storageKey = await commitExclusive(ctx.config.dataRoot, staged, digest);
      ctx.auth(request, 'artifact:write', key);
      const receipt = publishUpload(ctx, row, target, digest, storageKey, actorPayload(ctx, actor));
      ctx.audit(actor, 'artifact.put', 'asset', receipt.assetId ?? '', request.id);
      return send(request, reply, receipt, 201);
    } catch (error) {
      if (row) ctx.db.prepare("UPDATE upload_sessions SET state='failed',reserved_bytes=0,updated_at=? WHERE id=? AND state<>'completed'").run(Date.now(), row.id);
      throw error;
    } finally { release(); await discardStage(ctx, staged).catch(() => undefined); }
  });
  let cleanupPromise: Promise<void> | undefined;
  app.addHook('onReady', async () => { cleanupPromise = cleanupExpiredUploads(ctx).then(() => undefined).catch(() => app.log.error('上传会话清理失败')); });
  app.addHook('onClose', async () => { await cleanupPromise; });
}
