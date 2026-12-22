import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppContext, Principal } from './context.js';
import { fail, send } from './http.js';

export interface JobRow {
  id: string; type: string; state: string; payload_json: string; result_json: string | null;
  error_code: string | null; created_at: number; updated_at: number;
}
export type JobPayload = { ownerId: string; tokenId?: string; authVersion?: number; uploadId?: string; batchId?: string; mode?: string;
  nodeId?: string; expectedRevision?: number; operation?: string };
type JobHandler = (job: JobRow, payload: JobPayload) => Promise<unknown>;
const handlers = new WeakMap<AppContext, Map<string, JobHandler>>();

export function registerJobHandler(ctx: AppContext, type: string, handler: JobHandler): void {
  const existing = handlers.get(ctx) ?? new Map<string, JobHandler>();
  existing.set(type, handler);
  handlers.set(ctx, existing);
}

export function queueJob(ctx: AppContext, type: string, key: string, payload: JobPayload): string {
  const id = randomUUID();
  const now = Date.now();
  ctx.db.prepare(`INSERT OR IGNORE INTO jobs(id,type,state,idempotency_key,payload_json,created_at,updated_at)
    VALUES (?,?,'queued',?,?,?,?)`).run(id, type, key, JSON.stringify(payload), now, now);
  const row = ctx.db.prepare('SELECT id FROM jobs WHERE idempotency_key=?').get(key) as { id: string };
  return row.id;
}

export function validateJobActor(ctx: AppContext, payload: JobPayload, scope: string, objectKey?: string): void {
  const user = ctx.db.prepare('SELECT role,disabled_at,auth_version FROM users WHERE id=?').get(payload.ownerId) as
    { role: string; disabled_at: number | null; auth_version: number } | undefined;
  if (!user || user.disabled_at || (payload.authVersion !== undefined && user.auth_version !== payload.authVersion)) fail(403, 'FORBIDDEN', '任务账号已失效');
  if (!payload.tokenId) {
    if (user.role === 'viewer') fail(403, 'FORBIDDEN', '账号没有写入权限');
    return;
  }
  const token = ctx.db.prepare('SELECT scopes_json,prefixes_json,revoked_at,expires_at FROM api_tokens WHERE id=? AND owner_id=?')
    .get(payload.tokenId, payload.ownerId) as { scopes_json: string; prefixes_json: string; revoked_at: number | null; expires_at: number } | undefined;
  if (!token || token.revoked_at || token.expires_at <= Date.now()) fail(403, 'FORBIDDEN', '任务令牌已失效');
  const scopes: string[] = JSON.parse(token.scopes_json);
  const prefixes: string[] = JSON.parse(token.prefixes_json);
  if (!scopes.includes(scope)) fail(403, 'FORBIDDEN', '令牌缺少权限');
  if (objectKey && !prefixes.some(prefix => objectKey.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))) fail(403, 'FORBIDDEN', '令牌不允许写入该路径');
}

export function actorPayload(ctx: AppContext, actor: Principal): JobPayload {
  const user = ctx.db.prepare('SELECT auth_version FROM users WHERE id=?').get(actor.id) as { auth_version: number };
  return { ownerId: actor.id, tokenId: actor.tokenId, authVersion: user.auth_version };
}

export async function registerJobs(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get<{ Params: { id: string } }>('/api/v1/jobs/:id', async (request, reply) => {
    const actor = ctx.auth(request);
    const row = ctx.db.prepare('SELECT * FROM jobs WHERE id=?').get(request.params.id) as JobRow | undefined;
    if (!row) fail(404, 'NOT_FOUND', '任务不存在');
    const payload: JobPayload = JSON.parse(row.payload_json);
    if (!(actor.kind === 'user' && actor.role === 'admin') && (payload.ownerId !== actor.id || (actor.kind === 'token' && payload.tokenId !== actor.tokenId))) fail(403, 'FORBIDDEN', '不能读取其他账号的任务');
    return send(request, reply, { id: row.id, type: row.type, state: row.state, result: row.result_json ? JSON.parse(row.result_json) : null,
      errorCode: row.error_code, createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() });
  });
  let active: Promise<void> | undefined;
  let closing = false;
  const run = async (): Promise<void> => {
    const available = handlers.get(ctx);
    if (!available?.size || closing) return;
    const now = Date.now();
    for (const type of available.keys()) ctx.db.prepare("UPDATE jobs SET state='queued',lease_until=NULL WHERE type=? AND state='running' AND lease_until<?").run(type, now);
    const types = [...available.keys()];
    const row = ctx.db.prepare(`SELECT * FROM jobs WHERE state='queued' AND type IN (${types.map(() => '?').join(',')}) ORDER BY created_at,id LIMIT 1`).get(...types) as JobRow | undefined;
    if (!row) return;
    const claimed = ctx.db.prepare("UPDATE jobs SET state='running',attempts=attempts+1,lease_until=?,updated_at=? WHERE id=? AND state='queued'").run(now + 30000, now, row.id);
    if (!claimed.changes) return;
    const lease = setInterval(() => { ctx.db.prepare("UPDATE jobs SET lease_until=?,updated_at=? WHERE id=? AND state='running'").run(Date.now() + 30000, Date.now(), row.id); }, 5000);
    lease.unref();
    try {
      const handler = available.get(row.type);
      if (!handler) return;
      const result = await handler(row, JSON.parse(row.payload_json) as JobPayload);
      ctx.db.prepare("UPDATE jobs SET state='succeeded',result_json=?,lease_until=NULL,updated_at=? WHERE id=? AND state='running'").run(JSON.stringify(result ?? {}), Date.now(), row.id);
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'JOB_FAILED';
      ctx.db.prepare("UPDATE jobs SET state='failed',error_code=?,lease_until=NULL,updated_at=? WHERE id=? AND state='running'").run(code, Date.now(), row.id);
      app.log.error({ jobId: row.id, code }, '后台任务失败');
    } finally { clearInterval(lease); }
  };
  const tick = (): void => { if (!active && !closing) active = run().finally(() => { active = undefined; }); };
  const timer = setInterval(tick, 250);
  timer.unref();
  app.addHook('onClose', async () => { closing = true; clearInterval(timer); await active; });
  app.addHook('onReady', async () => { tick(); });
}
