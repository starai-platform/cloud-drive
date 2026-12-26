import { randomUUID } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppContext } from '../context.js';
import { fail } from '../http.js';
import { cleanupExpiredUploads } from '../uploads.js';
import { hashFile } from '../storage.js';
import { isRecord, iso, storageKey } from './shared.js';

const day = 86400000;
interface TrashNode { id: string; blob_sha256: string | null; deleted_at: number | null }

function purgeExpiredTrash(ctx: AppContext, now: number): { groups: number; nodes: number; protectedGroups: number } {
  const cutoff = now - ctx.config.trashRetentionDays * day;
  const saved = ctx.db.prepare("SELECT value_json FROM settings WHERE key='operations:trash-cursor'").get() as { value_json: string } | undefined;
  const savedValue: unknown = saved ? JSON.parse(saved.value_json) : null;
  const cursor = isRecord(savedValue) && typeof savedValue.id === 'string' ? savedValue.id : '';
  const select = ctx.db.prepare('SELECT id FROM nodes WHERE id=trash_group AND deleted_at<=? AND id>? ORDER BY id LIMIT 200');
  const batch = select.all(cutoff, cursor) as { id: string }[];
  const groups = batch.length || !cursor ? batch : select.all(cutoff, '') as { id: string }[];
  let nodes = 0;
  let purgedGroups = 0;
  let protectedGroups = 0;
  for (const group of groups) {
    const result = ctx.db.transaction((): number => {
      const descendants = ctx.db.prepare(`WITH RECURSIVE children AS (SELECT id,blob_sha256,deleted_at FROM nodes WHERE id=? UNION ALL
        SELECT n.id,n.blob_sha256,n.deleted_at FROM nodes n JOIN children c ON n.parent_id=c.id) SELECT * FROM children`).all(group.id) as TrashNode[];
      if (descendants.some(node => node.id === 'root' || node.deleted_at === null || node.deleted_at > cutoff)) return 0;
      const protectedBlob = ctx.db.prepare(`SELECT 1 FROM public_assets a WHERE a.blob_sha256=? AND (a.state='ready' OR a.protected_until>? OR
        EXISTS(SELECT 1 FROM release_items i JOIN release_batches r ON r.id=i.batch_id WHERE i.asset_id=a.id AND r.protected=1)) LIMIT 1`);
      if (descendants.some(node => node.blob_sha256 && protectedBlob.get(node.blob_sha256, now))) return 0;
      if (!descendants.length) return 0;
      // A retired, unprotected mapping survives independently of an expired private node.
      const cte = `WITH RECURSIVE children AS (SELECT id FROM nodes WHERE id=? UNION ALL SELECT n.id FROM nodes n JOIN children c ON n.parent_id=c.id)`;
      ctx.db.prepare(`${cte} UPDATE public_assets SET node_id=NULL WHERE node_id IN (SELECT id FROM children)`).run(group.id);
      ctx.db.prepare(`${cte} DELETE FROM nodes WHERE id IN (SELECT id FROM children)`).run(group.id);
      return descendants.length;
    }).immediate();
    if (result) { nodes += result; purgedGroups += 1; } else { protectedGroups += 1; }
  }
  ctx.db.prepare(`INSERT INTO settings(key,value_json,updated_at) VALUES ('operations:trash-cursor',?,?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at,revision=settings.revision+1`)
    .run(JSON.stringify({ id: groups.at(-1)?.id ?? '' }), now);
  return { groups: purgedGroups, nodes, protectedGroups };
}

async function registerOrphans(ctx: AppContext, now: number): Promise<{ discovered: number; registered: number; anomalies: number }> {
  const root = join(ctx.config.dataRoot, 'blobs');
  const first = await readdir(root, { withFileTypes: true });
  let discovered = 0;
  let registered = 0;
  let anomalies = 0;
  for (const a of first) {
    if (!/^[a-f0-9]{2}$/.test(a.name) || !a.isDirectory() || a.isSymbolicLink()) { anomalies += 1; continue; }
    for (const b of await readdir(join(root, a.name), { withFileTypes: true })) {
      if (!/^[a-f0-9]{2}$/.test(b.name) || !b.isDirectory() || b.isSymbolicLink()) { anomalies += 1; continue; }
      for (const item of await readdir(join(root, a.name, b.name), { withFileTypes: true })) {
        if (!/^[a-f0-9]{64}$/.test(item.name) || item.name.slice(0, 2) !== a.name || item.name.slice(2, 4) !== b.name || !item.isFile() || item.isSymbolicLink()) { anomalies += 1; continue; }
        if (ctx.db.prepare('SELECT 1 FROM blobs WHERE sha256=?').get(item.name)) continue;
        const file = join(root, a.name, b.name, item.name);
        const info = await lstat(file);
        if (!info.isFile() || info.isSymbolicLink() || info.mtimeMs > now - day) continue;
        discovered += 1;
        const digest = await hashFile(file);
        if (digest.sha256 !== item.name) { anomalies += 1; continue; }
        const changed = ctx.db.prepare(`INSERT OR IGNORE INTO blobs(sha256,sha512_base64,size_bytes,storage_key,state,created_at,gc_after)
          VALUES (?,?,?,?,'gc_pending',?,?)`).run(digest.sha256, digest.sha512, digest.size, storageKey(digest.sha256), Math.floor(info.mtimeMs), now + day);
        registered += changed.changes;
      }
    }
  }
  return { discovered, registered, anomalies };
}

export async function runMaintenance(ctx: AppContext, jobId: string = randomUUID(), now = Date.now()): Promise<Record<string, unknown>> {
  ctx.db.transaction(() => {
    const blocking = ctx.db.prepare("SELECT id FROM jobs WHERE id<>? AND ((type='backup' AND state IN ('queued','running')) OR (type='gc' AND state='running') OR (type='reconcile' AND state='running')) LIMIT 1").get(jobId);
    if (blocking) fail(409, 'MAINTENANCE_BUSY', '备份或其他维护任务正在执行', true);
    ctx.db.prepare("INSERT OR IGNORE INTO jobs(id,type,state,payload_json,lease_until,created_at,updated_at) VALUES (?,'reconcile','running',?,?,?,?)")
      .run(jobId, JSON.stringify({ ownerId: 'system', mode: 'maintenance' }), now + 30000, now, now);
  }).immediate();
  const heartbeat = setInterval(() => {
    if (ctx.db.open) ctx.db.prepare("UPDATE jobs SET lease_until=?,updated_at=? WHERE id=? AND state='running'").run(Date.now() + 30000, Date.now(), jobId);
  }, 5000);
  heartbeat.unref();
  try {
    const uploads = await cleanupExpiredUploads(ctx);
    const trash = purgeExpiredTrash(ctx, now);
    const aggregateCutoff = new Date(now);
    aggregateCutoff.setUTCMonth(aggregateCutoff.getUTCMonth() - 13);
    const lifecycle = ctx.db.transaction(() => ({
      sessions: ctx.db.prepare('DELETE FROM sessions WHERE expires_at<=? OR created_at<=?').run(now, now - 7 * day).changes,
      downloadTokens:ctx.db.prepare('DELETE FROM workspace_download_tokens WHERE expires_at<? OR revoked_at<?').run(now-30*day,now-30*day).changes,
      idempotency: ctx.db.prepare('DELETE FROM idempotency_records WHERE expires_at<=?').run(now).changes,
      verificationLabels: ctx.db.prepare("DELETE FROM settings WHERE key LIKE 'verification:%' AND json_extract(value_json,'$.expiresAt')<=?").run(now).changes,
      audit: ctx.db.prepare('DELETE FROM audit_events WHERE created_at<?').run(now - ctx.config.auditRetentionDays * day).changes,
      aggregates: ctx.db.prepare('DELETE FROM download_aggregates WHERE hour_utc<?').run(aggregateCutoff.toISOString()).changes,
      // Terminal upload sessions are only removed after their parts directory is gone.
      uploadSessions: ctx.db.prepare(`DELETE FROM upload_sessions WHERE state IN ('completed','failed','cancelled','expired') AND updated_at<=?
        AND NOT EXISTS(SELECT 1 FROM upload_parts WHERE session_id=upload_sessions.id)`).run(now - ctx.config.uploadSessionRetentionDays * day).changes,
    })).immediate();
    const orphans = await registerOrphans(ctx, now);
    const result = { trash, uploads, lifecycle, orphans, completedAt: iso(Date.now()) };
    ctx.db.prepare("UPDATE jobs SET state='succeeded',result_json=?,lease_until=NULL,updated_at=? WHERE id=?").run(JSON.stringify(result), Date.now(), jobId);
    ctx.db.prepare("INSERT INTO audit_events(actor_type,action,resource_type,resource_id,result,request_id,details_json,created_at) VALUES ('system','maintenance.complete','job',?,'success',?,?,?)")
      .run(jobId, jobId, JSON.stringify(result), Date.now());
    return result;
  } catch (error) {
    ctx.db.prepare("UPDATE jobs SET state='failed',error_code='MAINTENANCE_FAILED',lease_until=NULL,updated_at=? WHERE id=?").run(Date.now(), jobId);
    throw error;
  } finally { clearInterval(heartbeat); }
}
