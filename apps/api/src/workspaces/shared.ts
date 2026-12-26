import type { AppContext } from '../context.js';
import { fail } from '../http.js';

export interface WorkspaceRow { id: string; name: string; root_id: string; revision: number; created_at: number; updated_at: number;
  visibility:'public'|'private';slug:string;download_rate_limit:number;blocked_ips_json:string;policy_version:number }

export function workspaceIdValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) fail(400, 'INVALID_WORKSPACE', '空间标识无效');
  return value;
}

export function getWorkspace(ctx: AppContext, id = 'default'): WorkspaceRow {
  workspaceIdValue(id);
  const row = ctx.db.prepare('SELECT * FROM workspaces WHERE id=?').get(id) as WorkspaceRow | undefined;
  if (!row) fail(404, 'WORKSPACE_NOT_FOUND', '空间不存在');
  return row;
}

export function workspacesByIds(ctx: AppContext, ids: string[]): Map<string, WorkspaceRow> {
  const unique = [...new Set(ids)];
  const rows = unique.length
    ? ctx.db.prepare(`SELECT * FROM workspaces WHERE id IN (${unique.map(() => '?').join(',')})`).all(...unique) as WorkspaceRow[]
    : [];
  const map = new Map(rows.map(row => [row.id, row]));
  for (const id of unique) if (!map.has(id)) fail(404, 'WORKSPACE_NOT_FOUND', '空间不存在');
  return map;
}

export function nodeWorkspaceId(ctx: AppContext, id: string): string {
  const row = ctx.db.prepare('SELECT workspace_id FROM nodes WHERE id=?').get(id) as { workspace_id: string } | undefined;
  if (!row) fail(409, 'INVALID_PARENT', '目录或文件不存在');
  return row.workspace_id;
}

export function assertNodeWorkspace(ctx: AppContext, id: string, workspaceId: string): void {
  if (nodeWorkspaceId(ctx, id) !== workspaceId) fail(409, 'WORKSPACE_MISMATCH', '目录或文件不属于所选空间');
}

export const isWorkspaceRoot = (ctx: AppContext, id: string): boolean =>
  Boolean(ctx.db.prepare('SELECT 1 FROM workspaces WHERE root_id=?').get(id));

export function assertSameWorkspace(ctx: AppContext, nodeId: string, parentId: string): void {
  if (nodeWorkspaceId(ctx, nodeId) !== nodeWorkspaceId(ctx, parentId)) fail(409, 'CROSS_WORKSPACE_MOVE', '当前不支持跨空间移动，请在目标空间重新上传');
}
