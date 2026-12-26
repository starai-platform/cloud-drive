import {randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {AppContext,Principal} from './context.js';
import {fail,objectBody,revisionValue,send,textValue} from './http.js';
import {assertParent,assertPathLength,assertNodeUnlocked,authorizeNode,nodePath,nodePaths,subtreeSuffixBytes,validateName} from './files/shared.js';
import {actorPayload,queueJob,registerJobHandler,validateJobActor} from './jobs.js';
import {sendWorkspaceNode} from './workspaces/downloads.js';
import {fileDownloadUrlForPath} from './workspaces/policy.js';
import {assertNodeWorkspace,assertSameWorkspace,getWorkspace,isWorkspaceRoot,nodeWorkspaceId,workspacesByIds,workspaceIdValue} from './workspaces/shared.js';

type NodeRow={id:string;parent_id:string|null;workspace_id:string;kind:'file'|'folder';name:string;blob_sha256:string|null;revision:number;created_at:number;updated_at:number;deleted_at:number|null;trash_group:string|null;size_bytes:number|null;referenced:number};
const selectNode=`SELECT n.*,b.size_bytes,EXISTS(SELECT 1 FROM public_assets a WHERE a.blob_sha256=n.blob_sha256 AND (a.state='ready' OR a.protected_until>strftime('%s','now')*1000 OR EXISTS(SELECT 1 FROM release_items i JOIN release_batches r ON r.id=i.batch_id WHERE i.asset_id=a.id AND r.protected=1))) AS referenced FROM nodes n LEFT JOIN blobs b ON b.sha256=n.blob_sha256`;
const nodeDto=(row:NodeRow):Record<string,unknown>=>({id:row.id,parentId:row.parent_id,workspaceId:row.workspace_id,kind:row.kind,name:row.name,size:row.size_bytes,sha256:row.blob_sha256,revision:row.revision,createdAt:new Date(row.created_at).toISOString(),updatedAt:new Date(row.updated_at).toISOString(),deletedAt:row.deleted_at?new Date(row.deleted_at).toISOString():null,trashGroup:row.trash_group,referenced:!!row.referenced});
function nodeDtos(ctx:AppContext,actor:Principal,rows:NodeRow[]):Record<string,unknown>[] {
  if(!rows.length)return [];
  // Batched lookups: one query for workspaces and one recursive query for every path on the page.
  const workspaces=workspacesByIds(ctx,rows.map(row=>row.workspace_id));
  const paths=nodePaths(ctx,rows.map(row=>row.id));
  const assets=ctx.db.prepare(`SELECT a.node_id,a.object_key FROM public_assets a JOIN nodes n ON n.id=a.node_id AND n.kind='file' AND n.blob_sha256=a.blob_sha256 WHERE a.state='ready' AND a.node_id IN (${rows.map(()=>'?').join(',')}) ORDER BY a.object_key`).all(...rows.map(row=>row.id)) as {node_id:string;object_key:string}[];
  const urls=new Map<string,string>();
  for(const asset of assets){
    if(actor.kind==='token'&&!actor.prefixes.some(prefix=>asset.object_key.startsWith(prefix)))continue;
    if(!urls.has(asset.node_id))urls.set(asset.node_id,`${ctx.config.downloadOrigin}/${asset.object_key}`);
  }
  return rows.map(row=>{const workspace=workspaces.get(row.workspace_id)!;return {...nodeDto(row),...(row.id===workspace.root_id?{name:workspace.name,parentId:null}:{}),publicUrl:urls.get(row.id)??null,downloadUrl:row.kind==='file'?fileDownloadUrlForPath(ctx,workspace,paths.get(row.id)??''):null,downloadRequiresToken:workspace.visibility==='private'};});
}
function getNode(ctx:AppContext,id:string,deleted=false):NodeRow {
  const row=ctx.db.prepare(`${selectNode} WHERE n.id=? ${deleted?'':'AND n.deleted_at IS NULL'}`).get(id) as NodeRow|undefined;
  if(!row) fail(404,'NOT_FOUND','文件或目录不存在');return row;
}
function subtree(ctx:AppContext,id:string):NodeRow[] {
  return ctx.db.prepare(`${selectNode} WHERE n.id IN (WITH RECURSIVE children AS (SELECT id FROM nodes WHERE id=? UNION ALL SELECT n.id FROM nodes n JOIN children c ON n.parent_id=c.id) SELECT id FROM children)`).all(id) as NodeRow[];
}
function mutation(ctx:AppContext,request:FastifyRequest,id:string,scope='file:write'): {actor:Principal;node:NodeRow;body:Record<string,unknown>} {
  const actor=ctx.auth(request,scope); const node=getNode(ctx,id);authorizeNode(ctx,actor,id);
  if(isWorkspaceRoot(ctx,id)) fail(409,'ROOT_PROTECTED','空间根目录不可修改');const body=objectBody(request.body);
  const workspaceId=workspaceIdValue(body.workspaceId);if(workspaceId)assertNodeWorkspace(ctx,id,workspaceId);
  assertNodeUnlocked(ctx,id,true);
  if(revisionValue(body.expectedRevision)!==node.revision)fail(409,'REVISION_CONFLICT','文件已被修改，请刷新后重试');
  return {actor,node,body};
}
const breadcrumbs=(ctx:AppContext,id:string):Record<string,unknown>[]=>{
  const workspace=getWorkspace(ctx,nodeWorkspaceId(ctx,id));
  const rows=ctx.db.prepare(`WITH RECURSIVE chain AS (SELECT id,parent_id,name,workspace_id,0 AS level FROM nodes WHERE id=? UNION ALL SELECT n.id,n.parent_id,n.name,n.workspace_id,c.level+1 FROM nodes n JOIN chain c ON n.id=c.parent_id WHERE n.workspace_id=c.workspace_id) SELECT id,name FROM chain ORDER BY level DESC`).all(id) as {id:string;name:string}[];
  return rows.map(row=>({id:row.id,name:row.id===workspace.root_id?workspace.name:row.name}));
};
export async function registerFiles(app:FastifyInstance,ctx:AppContext):Promise<void> {
  const trashTree=(id:string,expectedRevision:number,jobId?:string):number=>ctx.db.transaction(()=>{
    const node=getNode(ctx,id,!!jobId);if(isWorkspaceRoot(ctx,node.id))fail(409,'ROOT_PROTECTED','空间根目录不可删除');
    const finish=(count:number):number=>{if(jobId)ctx.db.prepare("UPDATE jobs SET state='succeeded',result_json=?,lease_until=NULL,error_code=NULL,updated_at=? WHERE id=? AND type='bulk-file-operation' AND state IN ('queued','running')").run(JSON.stringify({id:node.id,count}),Date.now(),jobId);return count;};
    if(node.deleted_at!==null){
      if(!jobId||node.trash_group!==node.id||node.revision!==expectedRevision+1)fail(409,'REVISION_CONFLICT','目录已进入其他删除轮次，请刷新后重试');
      const receipt=ctx.db.prepare('SELECT COUNT(*) AS count FROM nodes WHERE trash_group=? AND deleted_at=?').get(node.id,node.deleted_at) as {count:number};
      return finish(receipt.count);
    }
    if(node.revision!==expectedRevision)fail(409,'REVISION_CONFLICT','目录已被修改，请刷新后重试');
    const descendants=subtree(ctx,node.id);if(descendants.some(row=>row.referenced))fail(409,'FILE_REFERENCED','该文件或子目录用于公开制品，请先在制品页处理引用');
    const now=Date.now();const count=ctx.db.prepare(`UPDATE nodes SET deleted_at=?,trash_group=?,revision=revision+1,updated_at=? WHERE deleted_at IS NULL AND id IN (WITH RECURSIVE children AS (SELECT id FROM nodes WHERE id=? UNION ALL SELECT n.id FROM nodes n JOIN children c ON n.parent_id=c.id) SELECT id FROM children)`).run(now,node.id,now,node.id).changes;
    return finish(count);
  }).immediate();
  registerJobHandler(ctx,'bulk-file-operation',async(_job,payload)=>{
    if(payload.operation!=='trash'||!payload.nodeId||!payload.expectedRevision)fail(400,'INVALID_REQUEST','目录任务参数无效');
    validateJobActor(ctx,payload,'file:delete',`${nodePath(ctx,payload.nodeId)}/`);
    const count=trashTree(payload.nodeId,payload.expectedRevision,_job.id);
    ctx.audit({id:payload.ownerId,role:'maintainer',kind:payload.tokenId?'token':'user',tokenId:payload.tokenId,scopes:[],prefixes:[]},'file.trash.complete','node',payload.nodeId,_job.id,{count});
    return {id:payload.nodeId,count};
  });
  const list=async(request:FastifyRequest,reply:import('fastify').FastifyReply,search=false)=>{
    const actor=ctx.auth(request,'file:read');const query=objectBody(request.query);const workspace=getWorkspace(ctx,workspaceIdValue(query.workspaceId));const parentId=typeof query.parentId==='string'?query.parentId:workspace.root_id;
    const limit=Number(query.limit??50);const offset=query.cursor===undefined?0:Number(query.cursor);
    if(!Number.isInteger(limit)||limit<1||limit>200||!Number.isSafeInteger(offset)||offset<0||offset>10000000)fail(400,'INVALID_REQUEST','分页参数无效');
    if(actor.kind==='token'&&workspace.id!=='default')fail(403,'FORBIDDEN','现有文件令牌只允许访问默认空间');
    if(!search){assertParent(ctx,parentId);assertNodeWorkspace(ctx,parentId,workspace.id);authorizeNode(ctx,actor,parentId,true);}
    const q=search?textValue(query.q,180).normalize('NFC').toLowerCase():'';
    const orders:Record<string,string>={name:'n.name_key',updatedAt:'n.updated_at',size:'b.size_bytes'};const order=orders[String(query.sort??'name')];if(!order)fail(400,'INVALID_REQUEST','排序字段无效');
    const direction=query.order==='desc'?'DESC':'ASC';
    const where=search?"n.name_key LIKE ? ESCAPE '\\'":"n.parent_id=?";const parameter=search?`%${q.replace(/[\\%_]/g,'\\$&')}%`:parentId;
    const rows=ctx.db.prepare(`${selectNode} WHERE n.deleted_at IS NULL AND n.workspace_id=? AND n.id<>? AND ${where} ORDER BY ${order} ${direction},n.id ${direction} LIMIT ? OFFSET ?`).all(workspace.id,workspace.root_id,parameter,limit+1,offset) as NodeRow[];
    const page=rows.slice(0,limit);
    let permitted:NodeRow[]=page;
    if(actor.kind==='token'){const paths=nodePaths(ctx,page.map(row=>row.id));permitted=page.filter(row=>{const folder=`${paths.get(row.id)??''}/`;return actor.prefixes.some(prefix=>folder.startsWith(prefix)||prefix.startsWith(folder));});}
    return send(request,reply,{items:nodeDtos(ctx,actor,permitted),workspaceId:workspace.id,nextCursor:rows.length>limit?String(offset+limit):null,breadcrumbs:search?[]:breadcrumbs(ctx,parentId)});
  };
  app.get('/api/v1/files',(request,reply)=>list(request,reply));
  app.get('/api/v1/files/search',(request,reply)=>list(request,reply,true));
  app.post('/api/v1/folders',async(request,reply)=>{
    const actor=ctx.auth(request,'file:write');const body=objectBody(request.body);const requestedWorkspace=workspaceIdValue(body.workspaceId);const parentId=textValue(body.parentId??getWorkspace(ctx,requestedWorkspace).root_id);const workspaceId=nodeWorkspaceId(ctx,parentId);const {name,nameKey}=validateName(body.name);const id=randomUUID();const now=Date.now();
    ctx.db.transaction(()=>{assertParent(ctx,parentId);if(requestedWorkspace)assertNodeWorkspace(ctx,parentId,requestedWorkspace);authorizeNode(ctx,actor,parentId);assertPathLength(ctx,parentId,name);ctx.db.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,workspace_id,created_by,created_at,updated_at) VALUES (?,?,'folder',?,?,?,?,?,?)").run(id,parentId,name,nameKey,workspaceId,actor.id,now,now);}).immediate();
    ctx.audit(actor,'folder.create','node',id,request.id);return send(request,reply,nodeDto(getNode(ctx,id)),201);
  });
  app.patch<{Params:{id:string}}>('/api/v1/files/:id',async(request,reply)=>{
    const {actor,node,body}=mutation(ctx,request,request.params.id);const {name,nameKey}=validateName(body.name??node.name);const parentId=textValue(body.parentId??node.parent_id);
    ctx.db.transaction(()=>{
      assertParent(ctx,parentId);assertSameWorkspace(ctx,node.id,parentId);authorizeNode(ctx,actor,parentId);const descendants=subtree(ctx,node.id);
      if(descendants.some(row=>row.id===parentId))fail(409,'INVALID_PARENT','不能将目录移动到自身或其子目录');
      assertPathLength(ctx,parentId,name,subtreeSuffixBytes(ctx,node.id));
      const result=ctx.db.prepare('UPDATE nodes SET name=?,name_key=?,parent_id=?,revision=revision+1,updated_at=? WHERE id=? AND revision=? AND deleted_at IS NULL').run(name,nameKey,parentId,Date.now(),node.id,node.revision);
      if(!result.changes)fail(409,'REVISION_CONFLICT','文件已被修改');
    }).immediate();ctx.audit(actor,'file.update','node',node.id,request.id);return send(request,reply,nodeDtos(ctx,actor,[getNode(ctx,node.id)])[0]);
  });
  app.delete<{Params:{id:string}}>('/api/v1/files/:id',async(request,reply)=>{
    const {actor,node}=mutation(ctx,request,request.params.id,'file:delete');
    const descendants=subtree(ctx,node.id);if(descendants.some(row=>row.referenced))fail(409,'FILE_REFERENCED','该文件或子目录用于公开制品，请先在制品页处理引用');
    if(descendants.length>200){const jobId=queueJob(ctx,'bulk-file-operation',`trash:${node.id}:${node.revision}`,{...actorPayload(ctx,actor),nodeId:node.id,expectedRevision:node.revision,operation:'trash'});ctx.audit(actor,'file.trash.queued','node',node.id,request.id);return send(request,reply,{id:node.id,jobId},202);}
    trashTree(node.id,node.revision);ctx.audit(actor,'file.trash','node',node.id,request.id);return send(request,reply,{id:node.id});
  });
  app.get<{Params:{id:string}}>('/api/v1/files/:id',async(request,reply)=>{const actor=ctx.auth(request,'file:read');const node=getNode(ctx,request.params.id);authorizeNode(ctx,actor,node.id);return send(request,reply,nodeDtos(ctx,actor,[node])[0]);});
  app.route<{Params:{id:string}}>({method:['GET','HEAD'],url:'/api/v1/files/:id/content',handler:async(request,reply)=>sendWorkspaceNode(ctx,request.params.id,request,reply)});
  app.get('/api/v1/trash',async(request,reply)=>{const actor=ctx.auth(request,'file:read');const query=objectBody(request.query);const workspace=getWorkspace(ctx,workspaceIdValue(query.workspaceId));if(actor.kind==='token'&&workspace.id!=='default')fail(403,'FORBIDDEN','现有文件令牌只允许访问默认空间');const rows=ctx.db.prepare(`${selectNode} WHERE n.workspace_id=? AND n.deleted_at IS NOT NULL AND n.id=n.trash_group ORDER BY n.deleted_at DESC,n.id LIMIT 200`).all(workspace.id) as NodeRow[];const paths=nodePaths(ctx,rows.map(row=>row.id));const visible=rows.filter(row=>actor.kind==='user'||actor.prefixes.some(prefix=>`${paths.get(row.id)??''}/`.startsWith(prefix)));return send(request,reply,{workspaceId:workspace.id,items:visible.map(row=>({...nodeDto(row),originalPath:paths.get(row.id)??'',expiresAt:new Date(row.deleted_at!+ctx.config.trashRetentionDays*86400000).toISOString()}))});});
  app.post<{Params:{id:string}}>('/api/v1/trash/:id/restore',async(request,reply)=>{
    const actor=ctx.auth(request,'file:write');const node=getNode(ctx,request.params.id,true);authorizeNode(ctx,actor,node.id);assertNodeUnlocked(ctx,node.id,true);if(!node.deleted_at||node.id!==node.trash_group)fail(409,'INVALID_REQUEST','请选择回收站分组');
    const body=request.body===undefined?{}:objectBody(request.body);const parentId=textValue(body.parentId??node.parent_id);const {name,nameKey}=validateName(body.name??node.name);const requestedWorkspace=workspaceIdValue(body.workspaceId);if(requestedWorkspace)assertNodeWorkspace(ctx,node.id,requestedWorkspace);
    ctx.db.transaction(()=>{assertParent(ctx,parentId);assertSameWorkspace(ctx,node.id,parentId);authorizeNode(ctx,actor,parentId);assertPathLength(ctx,parentId,name,subtreeSuffixBytes(ctx,node.id));const group=ctx.db.prepare('SELECT id FROM nodes WHERE trash_group=?').all(node.id) as {id:string}[];
      if(group.some(row=>row.id===parentId))fail(409,'INVALID_PARENT','不能恢复到自身子目录');
      ctx.db.prepare('UPDATE nodes SET parent_id=?,name=?,name_key=? WHERE id=?').run(parentId,name,nameKey,node.id);
      ctx.db.prepare('UPDATE nodes SET deleted_at=NULL,trash_group=NULL,revision=revision+1,updated_at=? WHERE trash_group=?').run(Date.now(),node.id);
    }).immediate();ctx.audit(actor,'file.restore','node',node.id,request.id);return send(request,reply,nodeDtos(ctx,actor,[getNode(ctx,node.id)])[0]);
  });
  app.delete<{Params:{id:string}}>('/api/v1/trash/:id',async(request,reply)=>{
    const actor=ctx.auth(request,'admin');const node=getNode(ctx,request.params.id,true);if(!node.deleted_at||node.id!==node.trash_group)fail(409,'INVALID_REQUEST','请选择已删除分组');
    ctx.db.transaction(()=>{const rows=subtree(ctx,node.id);if(rows.some(row=>row.referenced||!row.deleted_at))fail(409,'FILE_REFERENCED','分组包含受保护的引用');
      ctx.db.prepare('UPDATE public_assets SET node_id=NULL WHERE node_id IN (WITH RECURSIVE children AS (SELECT id FROM nodes WHERE id=? UNION ALL SELECT n.id FROM nodes n JOIN children c ON n.parent_id=c.id) SELECT id FROM children)').run(node.id);
      ctx.db.prepare('DELETE FROM nodes WHERE id IN (WITH RECURSIVE children AS (SELECT id FROM nodes WHERE id=? UNION ALL SELECT n.id FROM nodes n JOIN children c ON n.parent_id=c.id) SELECT id FROM children)').run(node.id);
    }).immediate();ctx.audit(actor,'file.purge','node',node.id,request.id);return send(request,reply,{id:node.id});
  });
}
