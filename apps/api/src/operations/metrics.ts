import { lstat, open, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { AppContext } from '../context.js';
import { errorCode, isRecord, iso } from './shared.js';

interface Cursor { source: string; device: string; inode: string; offset_bytes: number; generation: number; updated_at: number }
interface LogValue { hour: string; origin: string; objectKey: string; method: string; status: number; trafficClass: string; bodyBytes: number; totalBytes: number }
export interface CollectorHealth { collectedAt: string | null; lastEventAt: string | null; malformedLines: number; warnings: string[] }
interface CollectorResult { lines: number; bytes: number; health: CollectorHealth }

const healthKey = 'operations:log-health';
const windowBytes = 2 * 1024 * 1024;
const maximumPollBytes = 16 * 1024 * 1024;

export const collectorHealth = (ctx: AppContext): CollectorHealth => {
  const row = ctx.db.prepare('SELECT value_json FROM settings WHERE key=?').get(healthKey) as { value_json: string } | undefined;
  if (!row) return { collectedAt: null, lastEventAt: null, malformedLines: 0, warnings: [] };
  const value: unknown = JSON.parse(row.value_json);
  if (!isRecord(value)) return { collectedAt: null, lastEventAt: null, malformedLines: 0, warnings: ['统计水位格式异常'] };
  return {
    collectedAt: typeof value.collectedAt === 'string' ? value.collectedAt : null,
    lastEventAt: typeof value.lastEventAt === 'string' ? value.lastEventAt : null,
    malformedLines: typeof value.malformedLines === 'number' ? value.malformedLines : 0,
    warnings: Array.isArray(value.warnings) ? value.warnings.filter((item): item is string => typeof item === 'string') : [],
  };
};

const validCounter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function parseLogLine(line: string, source: 'admin' | 'download'): LogValue | null {
  const value: unknown = JSON.parse(line);
  if (!isRecord(value) || typeof value.time !== 'string' || typeof value.origin !== 'string' ||
      typeof value.path !== 'string' || typeof value.method !== 'string' ||
      !validCounter(value.status) || value.status < 100 || value.status > 599 ||
      !validCounter(value.body_bytes_sent) || !validCounter(value.bytes_sent)) throw new Error('Invalid access log line');
  const date = new Date(value.time);
  if (Number.isNaN(date.getTime())) throw new Error('Invalid access log timestamp');
  if (!['GET', 'HEAD'].includes(value.method)) return null;
  const file = source === 'admin' ? /^\/api\/v1\/files\/([^/?]+)\/content$/.exec(value.path) : null;
  const artifact = /^\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(exe|zip|dmg|blockmap)$/.test(value.path);
  const workspaceFile = /^\/d\/[^/?\u0000-\u001f]+\/(?:[^/?\u0000-\u001f]+\/)*[^/?\u0000-\u001f]+$/.test(value.path);
  if (source === 'admin' && !file) return null;
  if (source === 'download' && !artifact && !workspaceFile) return null;
  return {
    hour: `${date.toISOString().slice(0, 13)}:00:00.000Z`, origin: value.origin,
    objectKey: file ? `private:${file[1]}` : value.path.slice(1), method: value.method,
    status: value.status, trafficClass: value.traffic_class === 'verification' ? 'verification' : 'unknown',
    bodyBytes: value.body_bytes_sent, totalBytes: value.bytes_sent,
  };
}

async function findCursorFile(source: string, cursor: Cursor): Promise<string | null> {
  const names = await readdir(dirname(source));
  const candidates = names.filter(name => name === basename(source) || (name.startsWith(`${basename(source)}.`) && !name.endsWith('.gz')));
  for (const name of candidates) {
    const path = join(dirname(source), name);
    const info = await lstat(path);
    if (info.isFile() && String(info.dev) === cursor.device && String(info.ino) === cursor.inode) return path;
  }
  return null;
}

const saveHealth = (ctx: AppContext, health: CollectorHealth): void => {
  ctx.db.prepare(`INSERT INTO settings(key,value_json,updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,revision=settings.revision+1,updated_at=excluded.updated_at`)
    .run(healthKey, JSON.stringify(health), Date.now());
};

function commitWindow(ctx: AppContext, cursor: Cursor, lines: string[], nextOffset: number, source: 'admin' | 'download', health: CollectorHealth): CollectorHealth {
  const parsed = lines.map(line => {
    try { return { value: parseLogLine(line, source), malformed: false }; }
    catch { return { value: null, malformed: true }; }
  });
  const values = parsed.flatMap(item => item.value ? [item.value] : []);
  const updated: CollectorHealth = {
    ...health, collectedAt: iso(Date.now()),
    lastEventAt: [...values.map(value => value.hour), ...(health.lastEventAt ? [health.lastEventAt] : [])].sort().at(-1) ?? null,
    malformedLines: health.malformedLines + parsed.filter(item => item.malformed).length,
  };
  ctx.db.transaction(() => {
    const upsert = ctx.db.prepare(`INSERT INTO download_aggregates
      (hour_utc,origin,object_key,method,status,traffic_class,request_count,body_bytes,total_bytes)
      VALUES (?,?,?,?,?,?,1,?,?) ON CONFLICT(hour_utc,origin,object_key,method,status,traffic_class)
      DO UPDATE SET request_count=request_count+1,body_bytes=body_bytes+excluded.body_bytes,total_bytes=total_bytes+excluded.total_bytes`);
    values.forEach(value => upsert.run(value.hour, value.origin, value.objectKey, value.method, value.status, value.trafficClass, value.bodyBytes, value.totalBytes));
    ctx.db.prepare(`INSERT INTO log_cursors(source,device,inode,offset_bytes,generation,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(source) DO UPDATE SET device=excluded.device,inode=excluded.inode,offset_bytes=excluded.offset_bytes,generation=excluded.generation,updated_at=excluded.updated_at`)
      .run(cursor.source, cursor.device, cursor.inode, nextOffset, cursor.generation, Date.now());
    saveHealth(ctx, updated);
  }).immediate();
  return updated;
}

async function collectSource(ctx: AppContext, path: string, source: 'admin' | 'download', initialHealth: CollectorHealth): Promise<CollectorResult> {
  let health = initialHealth;
  let lines = 0;
  let bytes = 0;
  let cursor = ctx.db.prepare('SELECT * FROM log_cursors WHERE source=?').get(path) as Cursor | undefined;
  const liveInfo = await lstat(path);
  if (!liveInfo.isFile()) throw new Error('日志源不是普通文件');
  let selected = cursor ? await findCursorFile(path, cursor) : path;
  if (!selected) {
    health = { ...health, warnings: [...new Set([...health.warnings, `${source}: 旧日志已丢失或压缩，存在统计缺口`])].slice(-20) };
    cursor = undefined;
    selected = path;
  }
  for (let pass = 0; pass < 2; pass += 1) {
    const handle = await open(selected, 'r');
    let complete = false;
    try {
      const info = await handle.stat();
      if (cursor && (cursor.device !== String(info.dev) || cursor.inode !== String(info.ino))) throw new Error('日志轮换期间源文件已改变');
      let current: Cursor = cursor ?? { source: path, device: String(info.dev), inode: String(info.ino), offset_bytes: 0, generation: 0, updated_at: 0 };
      if (current.offset_bytes > info.size) {
        health = { ...health, warnings: [...new Set([...health.warnings, `${source}: 检测到日志截断，存在统计缺口`])].slice(-20) };
        current = { ...current, offset_bytes: 0, generation: current.generation + 1 };
      }
      while (bytes < maximumPollBytes) {
        const buffer = Buffer.alloc(Math.min(windowBytes, maximumPollBytes - bytes));
        const read = await handle.read(buffer, 0, buffer.length, current.offset_bytes);
        if (!read.bytesRead) { complete = true; break; }
        const chunk = buffer.subarray(0, read.bytesRead);
        const lastNewline = chunk.lastIndexOf(10);
        if (lastNewline < 0) {
          if (read.bytesRead < windowBytes && selected === path) break; // A live partial line is never acknowledged.
          if (read.bytesRead < windowBytes) {
            health = { ...health, warnings: [...new Set([...health.warnings, `${source}: 轮换旧日志末行不完整，存在统计缺口`])].slice(-20), malformedLines: health.malformedLines + 1 };
            health = commitWindow(ctx, current, [], current.offset_bytes + read.bytesRead, source, health);
            current = { ...current, offset_bytes: current.offset_bytes + read.bytesRead };
            bytes += read.bytesRead;
            complete = true;
            break;
          }
          health = { ...health, warnings: [...new Set([...health.warnings, `${source}: 丢弃超过2MiB的异常日志行`])].slice(-20), malformedLines: health.malformedLines + 1 };
          health = commitWindow(ctx, current, [], current.offset_bytes + read.bytesRead, source, health);
          current = { ...current, offset_bytes: current.offset_bytes + read.bytesRead };
          bytes += read.bytesRead;
          continue;
        }
        const completeBytes = lastNewline + 1;
        const rows = chunk.subarray(0, completeBytes).toString('utf8').split('\n').slice(0, -1);
        health = commitWindow(ctx, current, rows, current.offset_bytes + completeBytes, source, health);
        current = { ...current, offset_bytes: current.offset_bytes + completeBytes };
        lines += rows.length;
        bytes += completeBytes;
      }
      cursor = current;
    } finally { await handle.close(); }
    if (selected === path || !complete || bytes >= maximumPollBytes) break;
    // rename/create rotation: first exhaust the cursor's old inode, then start the live file.
    const latest = await stat(path);
    if (String(latest.dev) === cursor.device && String(latest.ino) === cursor.inode) break;
    cursor = { source: path, device: String(latest.dev), inode: String(latest.ino), offset_bytes: 0, generation: cursor.generation + 1, updated_at: Date.now() };
    selected = path;
    health = commitWindow(ctx, cursor, [], 0, source, health);
  }
  return { lines, bytes, health: { ...health, collectedAt: iso(Date.now()),
    warnings: health.warnings.filter(warning => warning !== `${source}: 尚未找到日志源` && warning !== `${source}: 读取日志失败`) } };
}

export async function collectLogs(ctx: AppContext): Promise<CollectorResult> {
  let health = collectorHealth(ctx);
  let lines = 0;
  let bytes = 0;
  const sources = [
    { path: ctx.config.logSourceDownload, kind: 'download' as const },
    { path: ctx.config.logSourceAdmin, kind: 'admin' as const },
  ].filter(item => item.path);
  for (const source of sources) {
    try {
      const result = await collectSource(ctx, source.path, source.kind, health);
      health = result.health;
      lines += result.lines;
      bytes += result.bytes;
    } catch (error) {
      const message = errorCode(error) === 'ENOENT' ? '尚未找到日志源' : '读取日志失败';
      health = { ...health, warnings: [...new Set([...health.warnings, `${source.kind}: ${message}`])].slice(-20) };
    }
  }
  saveHealth(ctx, health);
  return { lines, bytes, health };
}

export interface MetricsRange { from: string; to: string; timezone: string; interval: 'hour' | 'day'; status?: number; method?: string }

export function metricsRange(query: Record<string, unknown>, fallbackTimezone: string, now = Date.now()): MetricsRange {
  const timezone = typeof query.tz === 'string' ? query.tz : fallbackTimezone;
  new Intl.DateTimeFormat('zh-CN', { timeZone: timezone }).format();
  const from = typeof query.from === 'string' ? new Date(query.from) : new Date(now - 30 * 86400000);
  const to = typeof query.to === 'string' ? new Date(query.to) : new Date(now);
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to || to.getTime() - from.getTime() > 400 * 86400000) throw new Error('统计日期区间无效（最多400天）');
  const status = query.status === undefined ? undefined : Number(query.status);
  const method = typeof query.method === 'string' ? query.method : undefined;
  const interval = query.interval ?? 'day';
  if (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599)) throw new Error('状态码无效');
  if (method !== undefined && !['GET', 'HEAD'].includes(method)) throw new Error('方法无效');
  if (interval !== 'hour' && interval !== 'day') throw new Error('统计间隔无效');
  return { from: from.toISOString(), to: to.toISOString(), timezone, interval, status, method };
}

interface Aggregate { hour_utc: string; origin: string; object_key: string; method: string; status: number; traffic_class: string; request_count: number; body_bytes: number; total_bytes: number }

const loadAggregates = (ctx: AppContext, range: MetricsRange): Aggregate[] =>
  ctx.db.prepare(`SELECT hour_utc,status,'' AS origin,'' AS object_key,'' AS method,'' AS traffic_class,
    SUM(request_count) AS request_count,SUM(body_bytes) AS body_bytes,SUM(total_bytes) AS total_bytes
    FROM download_aggregates WHERE hour_utc>=? AND hour_utc<?
    AND (? IS NULL OR status=?) AND (? IS NULL OR method=?) GROUP BY hour_utc,status ORDER BY hour_utc`)
    .all(range.from, range.to, range.status ?? null, range.status ?? null, range.method ?? null, range.method ?? null) as Aggregate[];

export function metricsSummary(ctx: AppContext, range: MetricsRange): Record<string, unknown> {
  const rows = loadAggregates(ctx, range);
  const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: range.timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const daily = new Map<string, { date: string; bodyBytes: number; totalBytes: number; requests: number }>();
  rows.forEach(row => {
    const date = range.interval === 'hour' ? row.hour_utc : dateFormat.format(new Date(row.hour_utc));
    const previous = daily.get(date) ?? { date, bodyBytes: 0, totalBytes: 0, requests: 0 };
    daily.set(date, { date, bodyBytes: previous.bodyBytes + row.body_bytes, totalBytes: previous.totalBytes + row.total_bytes, requests: previous.requests + row.request_count });
  });
  const series = [...daily.values()].map(point => range.interval === 'hour' ? { ...point, hourUtc: point.date } : point);
  const health = collectorHealth(ctx);
  return {
    from: range.from, to: range.to, timezone: range.timezone,
    bodyBytes: rows.reduce((sum, row) => sum + row.body_bytes, 0),
    totalBytes: rows.reduce((sum, row) => sum + row.total_bytes, 0),
    requests: rows.reduce((sum, row) => sum + row.request_count, 0),
    errors: rows.filter(row => row.status >= 400).reduce((sum, row) => sum + row.request_count, 0),
    statuses: [...new Set(rows.map(row => row.status))].map(status => ({ status, requests: rows.filter(row => row.status === status).reduce((sum, row) => sum + row.request_count, 0) })),
    series, lastCollectedAt: health.collectedAt, collector: health,
    monthlyBudgetBytes: ctx.config.monthlyTransferBudgetBytes || null, providerBillingBytes: null,
    interval: range.interval, precision: range.interval, underlyingPrecision: 'hour', note: '源数据按UTC小时聚合；请求数不等于下载完成数，服务商账单量尚未接入',
  };
}

export function metricsObjects(ctx: AppContext, range: MetricsRange): Record<string, unknown> {
  const items = ctx.db.prepare(`SELECT object_key AS objectKey,SUM(body_bytes) AS bodyBytes,SUM(total_bytes) AS totalBytes,
    SUM(request_count) AS requests,SUM(CASE WHEN status>=400 THEN request_count ELSE 0 END) AS errors,
    SUM(CASE WHEN status=200 THEN request_count ELSE 0 END) AS success200,SUM(CASE WHEN status=206 THEN request_count ELSE 0 END) AS partial206,
    MAX(hour_utc) AS lastAccessAt FROM download_aggregates WHERE hour_utc>=? AND hour_utc<?
    AND (? IS NULL OR status=?) AND (? IS NULL OR method=?) GROUP BY object_key ORDER BY bodyBytes DESC,object_key LIMIT 201`)
    .all(range.from, range.to, range.status ?? null, range.status ?? null, range.method ?? null, range.method ?? null);
  return { items: items.slice(0, 200), lastCollectedAt: collectorHealth(ctx).collectedAt, truncated: items.length > 200 };
}
