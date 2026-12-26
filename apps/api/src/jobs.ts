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
  let closing = false;
  // One lane per job type: a long assemble no longer blocks backup/verify/reconcile (and vice versa).
  const lanes = new Map<string, number>();
  const settled = new Set<Promise<void>>();
  const limitFor = (type: string): number => (type === 'assemble' ? Math.max(1, ctx.config.assemblyConcurrency) : 1);
  const execute = async (row: JobRow, handler: JobHandler): Promise<void> => {
    const lease = setInterval(() => { ctx.db.prepare("UPDATE jobs SET lease_until=?,updated_at=? WHERE id=? AND state='running'").run(Date.now() + 30000, Date.now(), row.id); }, 5000);
    lease.unref();
    try {
      const result = await handler(row, JSON.parse(row.payload_json) as JobPayload);
      ctx.db.prepare("UPDATE jobs SET state='succeeded',result_json=?,lease_until=NULL,updated_at=? WHERE id=? AND state='running'").run(JSON.stringify(result ?? {}), Date.now(), row.id);
    } catch (error) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'JOB_FAILED';
      ctx.db.prepare("UPDATE jobs SET state='failed',error_code=?,lease_until=NULL,updated_at=? WHERE id=? AND state='running'").run(code, Date.now(), row.id);
      app.log.error({ jobId: row.id, code }, '后台任务失败');
    } finally { clearInterval(lease); }
  };
  const claim = (type: string): JobRow | undefined => {
    const now = Date.now();
    ctx.db.prepare("UPDATE jobs SET state='queued',lease_until=NULL WHERE type=? AND state='running' AND lease_until<?").run(type, now);
    const row = ctx.db.prepare("SELECT * FROM jobs WHERE state='queued' AND type=? ORDER BY created_at,id LIMIT 1").get(type) as JobRow | undefined;
    if (!row) return undefined;
    const claimed = ctx.db.prepare("UPDATE jobs SET state='running',attempts=attempts+1,lease_until=?,updated_at=? WHERE id=? AND state='queued'").run(now + 30000, now, row.id);
    return claimed.changes ? row : undefined;
  };
  const launch = (type: string, handler: JobHandler, row: JobRow): void => {
    lanes.set(type, (lanes.get(type) ?? 0) + 1);
    const task: Promise<void> = execute(row, handler)
      .catch(error => { app.log.error({ jobId: row.id, error }, '后台任务状态写回失败'); })
      .finally(() => {
        lanes.set(type, Math.max(0, (lanes.get(type) ?? 1) - 1));
        settled.delete(task);
      });
    settled.add(task);
  };
  // Backup and maintenance already exclude each other inside their handlers; claim them through one gate
  // so the second job waits for its turn instead of failing with MAINTENANCE_BUSY.
  const exclusiveGroup = new Set(['backup', 'reconcile']);
  const tick = (): void => {
    if (closing) return;
    const available = handlers.get(ctx);
    if (!available?.size) return;
    let exclusiveBusy = Boolean(ctx.db.prepare("SELECT 1 FROM jobs WHERE type IN ('backup','reconcile') AND state='running' AND lease_until>=? LIMIT 1").get(Date.now()));
    for (const [type, handler] of available) {
      if (exclusiveGroup.has(type)) {
        if (exclusiveBusy) continue;
        const row = claim(type);
        if (!row) continue;
        exclusiveBusy = true;
        launch(type, handler, row);
        continue;
      }
      const limit = limitFor(type);
      while ((lanes.get(type) ?? 0) < limit) {
        const row = claim(type);
        if (!row) break;
        launch(type, handler, row);
      }
    }
  };
  const timer = setInterval(tick, 250);
  timer.unref();
  app.addHook('onClose', async () => { closing = true; clearInterval(timer); await Promise.allSettled([...settled]); });
  app.addHook('onReady', async () => { tick(); });
}
