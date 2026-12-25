import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext, Principal } from '../context.js';
import { fail, objectBody, send, textValue } from '../http.js';
import { baseDownloadUrl, fileDownloadUrl } from './policy.js';
import { getWorkspace, type WorkspaceRow } from './shared.js';

const tokenHash = (token:string):string=>createHash('sha256').update(token).digest('hex');
interface DownloadTokenRow {id:string;workspace_id:string;node_id:string|null;label:string;owner_id:string;owner_auth_version:number;policy_version:number;created_at:number;expires_at:number;revoked_at:number|null}

function account(ctx:AppContext,request:FastifyRequest):Principal {
  const actor=ctx.auth(request,'file:read');if(actor.kind!=='user')fail(403,'FORBIDDEN','下载令牌管理需要团队账号登录');return actor;
}

export function downloadCredential(request:FastifyRequest):string|undefined {
  const query=objectBody(request.query);
  const queryToken=query.token;
  const authorization=request.headers.authorization;
  if(queryToken!==undefined&&typeof queryToken!=='string')fail(401,'DOWNLOAD_TOKEN_INVALID','下载令牌无效');
  if(authorization&&queryToken!==undefined)fail(400,'AMBIGUOUS_CREDENTIALS','请只使用一种下载令牌传递方式');
  if(authorization){if(!/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization))fail(401,'DOWNLOAD_TOKEN_INVALID','下载令牌无效');return authorization.slice(7);}
  if(typeof queryToken==='string'){if(!/^[A-Za-z0-9_-]{43}$/.test(queryToken))fail(401,'DOWNLOAD_TOKEN_INVALID','下载令牌无效');return queryToken;}
  return undefined;
}

export function verifyDownloadToken(ctx:AppContext,workspace:WorkspaceRow,nodeId:string|undefined,credential:string|undefined):{nodeId:string|null} {
  if(!credential)fail(401,'DOWNLOAD_TOKEN_REQUIRED','私有空间下载需要有效下载令牌');
  const row=ctx.db.prepare(`SELECT t.*,u.auth_version,u.disabled_at,u.role FROM workspace_download_tokens t JOIN users u ON u.id=t.owner_id WHERE t.token_hash=?`)
    .get(tokenHash(credential)) as (DownloadTokenRow&{auth_version:number;disabled_at:number|null;role:string})|undefined;
  if(!row||row.workspace_id!==workspace.id||row.policy_version!==workspace.policy_version||row.revoked_at!==null||row.expires_at<=Date.now()||row.disabled_at!==null||row.owner_auth_version!==row.auth_version||(nodeId!==undefined&&row.node_id!==null&&row.node_id!==nodeId)||(row.node_id===null&&row.role==='viewer'))fail(401,'DOWNLOAD_TOKEN_INVALID','下载令牌已过期、撤销或不适用于该文件');
  return {nodeId:row.node_id};
}

export async function registerDownloadTokens(app:FastifyInstance,ctx:AppContext):Promise<void> {
  app.post<{Params:{id:string}}>('/api/v1/workspaces/:id/download-tokens',async(request,reply)=>{
    const actor=account(ctx,request);const workspace=getWorkspace(ctx,request.params.id);const body=request.body===undefined?{}:objectBody(request.body);
    if(Object.keys(body).some(key=>!['label','nodeId','expiresInSeconds'].includes(key)))fail(400,'INVALID_REQUEST','下载令牌参数包含未知字段');
    const nodeId=body.nodeId===undefined?null:textValue(body.nodeId,100);
    if(nodeId!==null){const node=ctx.db.prepare("SELECT id FROM nodes WHERE id=? AND workspace_id=? AND kind='file' AND deleted_at IS NULL").get(nodeId,workspace.id);if(!node)fail(404,'NOT_FOUND','文件不属于该空间或已删除');}
    else if(actor.role==='viewer')fail(403,'FORBIDDEN','只读账号只能创建指定文件的下载令牌');
    const lifetime=body.expiresInSeconds??(nodeId?86400:604800);
    if(typeof lifetime!=='number'||!Number.isInteger(lifetime)||lifetime<60||lifetime>2592000)fail(400,'INVALID_EXPIRY','下载令牌有效期应为60秒到30天');
    const label=body.label===undefined?(nodeId?'文件下载':'空间下载'):textValue(body.label,100).trim();if(!label)fail(400,'INVALID_REQUEST','令牌名称不能为空');
    const user=ctx.db.prepare('SELECT auth_version FROM users WHERE id=?').get(actor.id) as {auth_version:number};
    const id=randomUUID();const token=randomBytes(32).toString('base64url');const now=Date.now();const expiresAt=now+lifetime*1000;
    ctx.db.prepare(`INSERT INTO workspace_download_tokens(id,workspace_id,token_hash,label,node_id,owner_id,owner_auth_version,policy_version,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(id,workspace.id,tokenHash(token),label,nodeId,actor.id,user.auth_version,workspace.policy_version,now,expiresAt);
    ctx.audit(actor,'download-token.create','download-token',id,request.id,{workspaceId:workspace.id,nodeId,expiresAt:new Date(expiresAt).toISOString()});
    const url=`${nodeId?fileDownloadUrl(ctx,workspace,nodeId):baseDownloadUrl(ctx,workspace)}?token=${token}`;
    return send(request,reply,{id,token,expiresAt:new Date(expiresAt).toISOString(),url},201);
  });
  app.get<{Params:{id:string}}>('/api/v1/workspaces/:id/download-tokens',async(request,reply)=>{
    const actor=account(ctx,request);const workspace=getWorkspace(ctx,request.params.id);
    const rows=ctx.db.prepare(`SELECT t.id,t.label,t.node_id,t.owner_id,t.created_at,t.expires_at,t.revoked_at,t.policy_version,t.owner_auth_version,u.auth_version,u.disabled_at,u.role FROM workspace_download_tokens t JOIN users u ON u.id=t.owner_id WHERE t.workspace_id=? AND (?<> 'viewer' OR t.owner_id=?) ORDER BY t.created_at DESC,t.id LIMIT 200`)
      .all(workspace.id,actor.role,actor.id) as (DownloadTokenRow&{auth_version:number;disabled_at:number|null;role:string})[];
    return send(request,reply,{items:rows.map(row=>({id:row.id,label:row.label,nodeId:row.node_id,ownerId:row.owner_id,createdAt:new Date(row.created_at).toISOString(),expiresAt:new Date(row.expires_at).toISOString(),revokedAt:row.revoked_at?new Date(row.revoked_at).toISOString():null,active:row.revoked_at===null&&row.expires_at>Date.now()&&row.policy_version===workspace.policy_version&&row.owner_auth_version===row.auth_version&&row.disabled_at===null&&(row.node_id!==null||row.role!=='viewer')}))});
  });
  app.delete<{Params:{id:string;tokenId:string}}>('/api/v1/workspaces/:id/download-tokens/:tokenId',async(request,reply)=>{
    const actor=account(ctx,request);getWorkspace(ctx,request.params.id);
    const row=ctx.db.prepare('SELECT id,owner_id FROM workspace_download_tokens WHERE id=? AND workspace_id=?').get(request.params.tokenId,request.params.id) as {id:string;owner_id:string}|undefined;
    if(!row)fail(404,'NOT_FOUND','下载令牌不存在');if(actor.role==='viewer'&&row.owner_id!==actor.id)fail(403,'FORBIDDEN','只能撤销自己创建的下载令牌');
    ctx.db.prepare('UPDATE workspace_download_tokens SET revoked_at=COALESCE(revoked_at,?) WHERE id=?').run(Date.now(),row.id);ctx.audit(actor,'download-token.revoke','download-token',row.id,request.id);return reply.code(204).send();
  });
}
