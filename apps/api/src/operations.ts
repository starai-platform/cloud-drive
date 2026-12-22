import { access, lstat, statfs } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from './context.js';
import { fail, send } from './http.js';
import { actorPayload, queueJob, registerJobHandler, validateJobActor } from './jobs.js';
import { createBackup } from './operations/backup.js';
import { collectLogs, collectorHealth, metricsObjects, metricsRange, metricsSummary } from './operations/metrics.js';
import { runMaintenance } from './operations/maintenance.js';

export { createBackup, verifyBackup, restoreBackup, verifyRestoredDirectory } from './operations/backup.js';
export { collectLogs, collectorHealth, metricsRange, metricsSummary, metricsObjects } from './operations/metrics.js';
export { planGc, applyGc } from './operations/gc.js';
export { runMaintenance } from './operations/maintenance.js';

export async function registerOperations(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/v1/health/ready', async (request, reply) => {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip)) fail(404, 'NOT_FOUND', '接口不存在');
    try {
      ctx.db.prepare('SELECT 1').get();
      await access(ctx.config.dataRoot, constants.R_OK | constants.W_OK);
      const paths = await Promise.all(['blobs', 'staging', 'uploads'].map(name => lstat(join(ctx.config.dataRoot, name))));
      if (!paths.every(info => info.isDirectory() && !info.isSymbolicLink() && info.dev === paths[0]?.dev)) throw new Error('Storage directory unavailable');
      const disk = await statfs(ctx.config.dataRoot);
      if (disk.blocks <= 0 || disk.bsize <= 0) throw new Error('Storage unavailable');
      return send(request, reply, { ready: true });
    } catch { return fail(503, 'STORAGE_UNAVAILABLE', '服务尚未就绪', true); }
  });
  app.get<{ Querystring: Record<string, unknown> }>('/api/v1/metrics/summary', async (request, reply) => {
    ctx.auth(request, 'metrics:read');
    try { return send(request, reply, metricsSummary(ctx, metricsRange(request.query, ctx.config.transferBudgetTimezone))); }
    catch { return fail(400, 'INVALID_QUERY', '统计日期、时区或筛选参数无效'); }
  });
  app.get<{ Querystring: Record<string, unknown> }>('/api/v1/metrics/objects', async (request, reply) => {
    ctx.auth(request, 'metrics:read');
    try { return send(request, reply, metricsObjects(ctx, metricsRange(request.query, ctx.config.transferBudgetTimezone))); }
    catch { return fail(400, 'INVALID_QUERY', '统计日期、时区或筛选参数无效'); }
  });
  app.get<{ Querystring: Record<string, unknown> }>('/api/v1/audit', async (request, reply) => {
    const actor = ctx.auth(request);
    if (actor.kind !== 'user' || actor.role !== 'admin') fail(403, 'FORBIDDEN', '只有管理员可以查看审计日志');
    const before = request.query.cursor === undefined ? Number.MAX_SAFE_INTEGER : Number(request.query.cursor);
    const limit = request.query.limit === undefined ? 50 : Number(request.query.limit);
    if (!Number.isSafeInteger(before) || before <= 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) fail(400, 'INVALID_QUERY', '审计分页参数无效');
    const action = typeof request.query.action === 'string' ? request.query.action : null;
    const result = typeof request.query.result === 'string' ? request.query.result : null;
    const rows = ctx.db.prepare(`SELECT id,actor_id,actor_type,action,resource_type,resource_id,result,request_id,created_at,details_json
      FROM audit_events WHERE id<? AND (? IS NULL OR action=?) AND (? IS NULL OR result=?) ORDER BY id DESC LIMIT ?`)
      .all(before, action, action, result, result, limit + 1) as {
        id: number; actor_id: string | null; actor_type: string; action: string; resource_type: string | null; resource_id: string | null;
        result: string; request_id: string; created_at: number; details_json: string }[];
    return send(request, reply, { items: rows.slice(0, limit).map(row => ({ id: row.id, actorId: row.actor_id, actorType: row.actor_type,
      action: row.action, resourceType: row.resource_type, resourceId: row.resource_id, result: row.result, requestId: row.request_id,
      createdAt: new Date(row.created_at).toISOString(), details: JSON.parse(row.details_json) as Record<string, unknown> })), nextCursor: rows.length > limit ? String(rows[limit - 1]?.id) : null });
  });
  app.get('/api/v1/maintenance/status', async (request, reply) => {
    const actor = ctx.auth(request, 'metrics:read');
    const disk = await statfs(ctx.config.dataRoot);
    const totalBytes = disk.blocks * disk.bsize;
    const freeBytes = disk.bavail * disk.bsize;
    const thresholdBytes = Math.max(ctx.config.minFreeDiskBytes, totalBytes * ctx.config.minFreeDiskPercent / 100);
    const stored = ctx.db.prepare("SELECT COALESCE(SUM(size_bytes),0) AS bytes FROM blobs WHERE state='ready'").get() as { bytes: number };
    const reserved = ctx.db.prepare('SELECT COALESCE(SUM(reserved_bytes),0) AS bytes FROM upload_sessions').get() as { bytes: number };
    const active = ctx.db.prepare("SELECT COUNT(*) AS count FROM upload_sessions WHERE state IN ('created','uploading','assembling','verifying')").get() as { count: number };
    const latest = ctx.db.prepare("SELECT id,updated_at FROM jobs WHERE type='backup' AND state='succeeded' ORDER BY updated_at DESC LIMIT 1").get() as { id: string; updated_at: number } | undefined;
    return send(request, reply, { disk: { totalBytes, freeBytes, thresholdBytes, lowSpace: freeBytes < thresholdBytes, storedBytes: stored.bytes, reservedBytes: reserved.bytes },
      activeUploads: active.count, collector: collectorHealth(ctx), lastBackup: actor.role === 'admin' && latest ? { id: latest.id, completedAt: new Date(latest.updated_at).toISOString() } : null,
      backupOverdue: !latest || Date.now() - latest.updated_at > 26 * 3600000 });
  });
  app.post('/api/v1/maintenance/backups', async (request, reply) => {
    const actor = ctx.auth(request);
    if (actor.kind !== 'user' || actor.role !== 'admin') fail(403, 'FORBIDDEN', '只有管理员可以创建备份');
    const existing = ctx.db.prepare("SELECT id FROM jobs WHERE type='backup' AND state IN ('queued','running') ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
    const jobId = existing?.id ?? queueJob(ctx, 'backup', `backup:${randomUUID()}`, actorPayload(ctx, actor));
    ctx.audit(actor, 'backup.create', 'job', jobId, request.id);
    return send(request, reply, { jobId }, 202);
  });
  registerJobHandler(ctx, 'backup', async (job, payload) => {
    validateJobActor(ctx, payload, 'maintenance:write');
    const user = ctx.db.prepare('SELECT role FROM users WHERE id=?').get(payload.ownerId) as { role: string } | undefined;
    if (user?.role !== 'admin' || payload.tokenId) fail(403, 'FORBIDDEN', '备份任务必须由管理员账号创建');
    const result = await createBackup(ctx, job.id, payload.ownerId);
    const { path: _path, ...publicResult } = result;
    return publicResult;
  });
  registerJobHandler(ctx, 'reconcile', async (job, payload) => {
    if (payload.mode !== 'maintenance' || payload.ownerId !== 'system') fail(403, 'FORBIDDEN', '维护任务参数无效');
    return runMaintenance(ctx, job.id);
  });
  let running: Promise<void> | undefined;
  let closing = false;
  const tick = (): void => {
    if (closing || running) return;
    queueJob(ctx, 'reconcile', `maintenance:${Math.floor(Date.now() / 3600000)}`, { ownerId: 'system', mode: 'maintenance' });
    running = collectLogs(ctx).then(() => undefined).catch(() => app.log.error('日志采集失败')).finally(() => { running = undefined; });
  };
  const timer = setInterval(tick, ctx.config.metricsPollSeconds * 1000);
  timer.unref();
  app.addHook('onReady', async () => { tick(); });
  app.addHook('onClose', async () => { closing = true; clearInterval(timer); await running; });
}
