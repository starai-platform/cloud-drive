import type { AppContext, Principal } from '../context.js';
import { fail } from '../http.js';
import { nodeWorkspaceId } from '../workspaces/shared.js';
export function validateName(value: unknown): {name:string;nameKey:string} {
  if(typeof value!=='string') fail(400,'INVALID_NAME','名称不能为空');
  const name=value.normalize('NFC');
  if(!name.trim()||name==='.'||name==='..'||/[\\/\u0000-\u001f\u007f]/.test(name)||Buffer.byteLength(name)>180) fail(400,'INVALID_NAME','名称不能包含路径分隔符或控制字符，最多 180 字节');
  return {name,nameKey:name.toLowerCase()};
}
export function assertParent(ctx: AppContext,parentId:string): void {
  const row=ctx.db.prepare("SELECT id FROM nodes WHERE id=? AND kind='folder' AND deleted_at IS NULL").get(parentId);
  if(!row) fail(409,'INVALID_PARENT','目标目录不存在或已删除');
  assertNodeUnlocked(ctx,parentId);
}
export function assertNodeUnlocked(ctx:AppContext,id:string,descendants=false):void {
  const rows=ctx.db.prepare("SELECT json_extract(payload_json,'$.nodeId') AS nodeId FROM jobs WHERE type='bulk-file-operation' AND state IN ('queued','running')").all() as {nodeId:string}[];
  if(!rows.length)return;
  const chain=ctx.db.prepare(`WITH RECURSIVE chain AS (SELECT id,parent_id FROM nodes WHERE id=? UNION ALL SELECT n.id,n.parent_id FROM nodes n JOIN chain c ON n.id=c.parent_id) SELECT id FROM chain`).all(id) as {id:string}[];
  const tree=descendants?ctx.db.prepare(`WITH RECURSIVE tree AS (SELECT id FROM nodes WHERE id=? UNION ALL SELECT n.id FROM nodes n JOIN tree t ON n.parent_id=t.id) SELECT id FROM tree`).all(id) as {id:string}[]:[];
  if(rows.some(row=>chain.some(node=>node.id===row.nodeId)||tree.some(node=>node.id===row.nodeId)))fail(409,'FILE_BUSY','目录正在执行后台操作，请稍后重试',true);
}
export function nodePath(ctx: AppContext,id:string): string {
  const rows=ctx.db.prepare(`WITH RECURSIVE chain AS (SELECT id,parent_id,name,workspace_id,0 AS level FROM nodes WHERE id=? UNION ALL SELECT n.id,n.parent_id,n.name,n.workspace_id,c.level+1 FROM nodes n JOIN chain c ON n.id=c.parent_id WHERE c.level<512 AND n.workspace_id=c.workspace_id) SELECT name FROM chain WHERE id<>(SELECT root_id FROM workspaces WHERE workspaces.id=chain.workspace_id) ORDER BY level DESC`).all(id) as {name:string}[];
  return rows.map(row=>row.name).join('/');
}
// Batched variant of nodePath for list endpoints: one recursive query resolves every requested node.
export function nodePaths(ctx: AppContext, ids: string[]): Map<string, string> {
  const result = new Map<string, string>();
  if (!ids.length) return result;
  // Same semantics as nodePath: the workspace root is never part of the path, so recursion stops before it.
  const rows = ctx.db.prepare(`WITH RECURSIVE chain(root_id,id,parent_id,name,workspace_id,level,path) AS (
      SELECT id,id,parent_id,name,workspace_id,0,CASE WHEN EXISTS(SELECT 1 FROM workspaces w WHERE w.root_id=nodes.id) THEN '' ELSE name END FROM nodes WHERE id IN (${ids.map(() => '?').join(',')})
      UNION ALL
      SELECT c.root_id,n.id,n.parent_id,n.name,n.workspace_id,c.level+1,
        CASE WHEN c.path='' THEN n.name ELSE n.name||'/'||c.path END
      FROM nodes n JOIN chain c ON n.id=c.parent_id WHERE c.level<512 AND n.workspace_id=c.workspace_id
        AND NOT EXISTS(SELECT 1 FROM workspaces w WHERE w.root_id=n.id)
    ) SELECT root_id AS rootId,path,MAX(level) AS level FROM chain GROUP BY root_id`).all(...ids) as {rootId:string;path:string}[];
  for (const row of rows) result.set(row.rootId, row.path);
  return result;
}
export function authorizeNode(ctx:AppContext,actor:Principal,id:string,includeAncestors=false):void {
  if(actor.kind==='user') return;
  if(nodeWorkspaceId(ctx,id)!=='default')fail(403,'FORBIDDEN','现有文件令牌只允许访问默认空间');
  const name=nodePath(ctx,id); const asFolder=name?`${name}/`:'';
  if(!actor.prefixes.some(prefix=>asFolder.startsWith(prefix)||(includeAncestors&&prefix.startsWith(asFolder)))) fail(403,'FORBIDDEN','令牌不允许访问此目录或文件');
}
export function assertPathLength(ctx:AppContext,parentId:string,name:string,subtreeBytes=0):void {
  if(Buffer.byteLength(`${nodePath(ctx,parentId)}/${name}`)+subtreeBytes>1024) fail(400,'INVALID_NAME','完整路径最多为 1,024 字节');
}
export function subtreeSuffixBytes(ctx:AppContext,id:string):number {
  const row=ctx.db.prepare(`WITH RECURSIVE tree AS (SELECT id,'' AS relative FROM nodes WHERE id=? UNION ALL SELECT n.id,t.relative||'/'||n.name FROM nodes n JOIN tree t ON n.parent_id=t.id) SELECT COALESCE(MAX(length(CAST(relative AS BLOB))),0) AS bytes FROM tree`).get(id) as {bytes:number};
  return row.bytes;
}
