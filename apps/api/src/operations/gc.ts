import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AppContext } from '../context.js';
import { fail } from '../http.js';
import { blobFile, errorCode, isRecord, iso, storageKey } from './shared.js';

interface GcItem { sha256: string; size: number; storageKey: string; createdAt: number }
export interface GcPlan { formatVersion: 1; id: string; createdAt: string; notBefore: string; schema: string; items: GcItem[] }

const minimumAge = 24 * 60 * 60 * 1000;
const schemaSignature = (ctx: AppContext): string => JSON.stringify(ctx.db.prepare('SELECT version,sha256 FROM schema_migrations ORDER BY version').all());

const hasReferences = (ctx: AppContext, hash: string, now: number): boolean => Boolean(ctx.db.prepare(`SELECT 1 WHERE
  EXISTS(SELECT 1 FROM nodes WHERE blob_sha256=?) OR
  EXISTS(SELECT 1 FROM public_assets a WHERE a.blob_sha256=? AND
    (a.state='ready' OR a.protected_until>? OR a.retired_at IS NULL OR a.retired_at>? OR
      EXISTS(SELECT 1 FROM release_items i JOIN release_batches r ON r.id=i.batch_id WHERE i.asset_id=a.id AND r.protected=1)))`)
  .get(hash, hash, now, now - minimumAge));

function ensureMaintenanceIdle(ctx: AppContext, exceptId = ''): void {
  const blocking = ctx.db.prepare(`SELECT id FROM jobs WHERE id<>? AND
    ((type IN ('assemble','verify','backup','reconcile') AND state IN ('queued','running')) OR (type='gc' AND state='running')) LIMIT 1`).get(exceptId);
  if (blocking) fail(409, 'MAINTENANCE_BUSY', '存在上传校验、备份或清理任务，不能执行垃圾回收', true);
}

export function planGc(ctx: AppContext, ownerId = 'system', now = Date.now()): GcPlan {
  return ctx.db.transaction(() => {
    ensureMaintenanceIdle(ctx);
    const candidates = ctx.db.prepare('SELECT sha256,size_bytes AS size,storage_key AS storageKey,created_at AS createdAt FROM blobs WHERE created_at<=? ORDER BY sha256')
      .all(now - minimumAge) as GcItem[];
    const items = candidates.filter(item => !hasReferences(ctx, item.sha256, now));
    const plan: GcPlan = { formatVersion: 1, id: randomUUID(), createdAt: iso(now), notBefore: iso(now + minimumAge), schema: schemaSignature(ctx), items };
    ctx.db.prepare("INSERT INTO jobs(id,type,state,idempotency_key,payload_json,created_at,updated_at) VALUES (?,'gc','queued',?,?,?,?)")
      .run(plan.id, `gc-plan:${plan.id}`, JSON.stringify({ ownerId, plan }), now, now);
    items.forEach(item => ctx.db.prepare("UPDATE blobs SET state='gc_pending',gc_after=? WHERE sha256=?").run(now + minimumAge, item.sha256));
    return plan;
  }).immediate();
}

const loadPlan = (ctx: AppContext, id: string): GcPlan => {
  const row = ctx.db.prepare("SELECT payload_json FROM jobs WHERE id=? AND type='gc'").get(id) as { payload_json: string } | undefined;
  if (!row) fail(404, 'NOT_FOUND', '找不到该垃圾回收计划');
  const payload: unknown = JSON.parse(row.payload_json);
  if (!isRecord(payload) || !isRecord(payload.plan) || payload.plan.formatVersion !== 1 || payload.plan.id !== id ||
      typeof payload.plan.notBefore !== 'string' || typeof payload.plan.createdAt !== 'string' || typeof payload.plan.schema !== 'string' || !Array.isArray(payload.plan.items)) fail(409, 'GC_PLAN_INVALID', '垃圾回收计划格式无效');
  const items = payload.plan.items.map((item: unknown): GcItem => {
    if (!isRecord(item) || typeof item.sha256 !== 'string' || typeof item.storageKey !== 'string' ||
      typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 0 || typeof item.createdAt !== 'number' ||
      item.storageKey !== storageKey(item.sha256)) fail(409, 'GC_PLAN_INVALID', '垃圾回收条目无效');
    return { sha256: item.sha256, storageKey: item.storageKey, size: item.size, createdAt: item.createdAt };
  });
  return { formatVersion: 1, id, createdAt: payload.plan.createdAt, notBefore: payload.plan.notBefore, schema: payload.plan.schema, items };
};

export function applyGc(ctx: AppContext, id: string, now = Date.now()): Record<string, unknown> {
  const plan = loadPlan(ctx, id);
  if (Date.parse(plan.notBefore) > now) fail(409, 'GC_GRACE_PERIOD', '垃圾回收计划尚在24小时宽限期内');
  if (plan.schema !== schemaSignature(ctx)) fail(409, 'GC_PLAN_STALE', '数据库版本已改变，请重新生成清理计划');
  const existing = ctx.db.prepare("SELECT state,result_json FROM jobs WHERE id=?").get(id) as { state: string; result_json: string | null };
  if (existing.state === 'succeeded' && existing.result_json) return JSON.parse(existing.result_json) as Record<string, unknown>;
  ctx.db.transaction(() => {
    ensureMaintenanceIdle(ctx, id);
    ctx.db.prepare("UPDATE jobs SET state='running',lease_until=?,attempts=attempts+1,updated_at=? WHERE id=?").run(now + 30000, now, id);
  }).immediate();
  const removed: string[] = [];
  const skipped: string[] = [];
  try {
    for (const item of plan.items) {
      const applied = ctx.db.transaction((): boolean => {
        ensureMaintenanceIdle(ctx, id);
        const row = ctx.db.prepare('SELECT state,gc_after,size_bytes,storage_key FROM blobs WHERE sha256=?').get(item.sha256) as
          { state: string; gc_after: number | null; size_bytes: number; storage_key: string } | undefined;
        if (!row || row.state !== 'gc_pending' || row.gc_after === null || row.gc_after > now ||
            row.size_bytes !== item.size || row.storage_key !== item.storageKey || hasReferences(ctx, item.sha256, now)) return false;
        const path = blobFile(ctx.config.dataRoot, item.sha256);
        try {
          const info = lstatSync(path);
          if (!info.isFile() || info.isSymbolicLink() || info.size !== item.size) fail(409, 'STORAGE_CHANGED', '垃圾回收对象已改变，已停止清理');
          // This single metadata recheck + unlink is synchronous inside BEGIN IMMEDIATE.
          // A concurrent uploader cannot install a reference between the check and unlink.
          unlinkSync(path);
          if (process.platform !== 'win32') {
            const parent = openSync(dirname(path), 'r');
            try { fsyncSync(parent); } finally { closeSync(parent); }
          }
        } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
        return true;
      }).immediate();
      (applied ? removed : skipped).push(item.sha256);
    }
    const result = { planId: id, removed, skipped, bytes: plan.items.filter(item => removed.includes(item.sha256)).reduce((sum, item) => sum + item.size, 0), completedAt: iso(now) };
    ctx.db.prepare("UPDATE jobs SET state='succeeded',result_json=?,lease_until=NULL,updated_at=? WHERE id=?").run(JSON.stringify(result), now, id);
    return result;
  } catch (error) {
    ctx.db.prepare("UPDATE jobs SET state='failed',error_code='GC_FAILED',lease_until=NULL,updated_at=? WHERE id=?").run(now, id);
    throw error;
  }
}
