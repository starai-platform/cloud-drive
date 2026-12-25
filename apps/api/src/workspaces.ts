import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from './context.js';
import { fail, objectBody, revisionValue, send } from './http.js';
import { validateName } from './files/shared.js';
import { getWorkspace, type WorkspaceRow } from './workspaces/shared.js';
import { baseDownloadUrl, blockedIpsValue, generatedSlug, rateLimitValue, slugValue } from './workspaces/policy.js';
import { registerDownloadTokens } from './workspaces/tokens.js';

const dto = (ctx:AppContext,row: WorkspaceRow): Record<string, unknown> => ({ id: row.id, name: row.name, rootId: row.root_id, revision: row.revision,
  visibility:row.visibility,slug:row.slug,downloadRateLimit:row.download_rate_limit,blockedIps:JSON.parse(row.blocked_ips_json) as string[],policyVersion:row.policy_version,downloadBaseUrl:baseDownloadUrl(ctx,row),
  createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() });

const workspaceName = (value: unknown): ReturnType<typeof validateName> => validateName(typeof value === 'string' ? value.trim() : value);

function workspaceActor(ctx: AppContext, request: FastifyRequest, write = false): ReturnType<AppContext['auth']> {
  const actor = ctx.auth(request, write ? 'file:write' : 'file:read');
  if (actor.kind !== 'user') fail(403, 'FORBIDDEN', '空间管理需要团队账号登录');
  return actor;
}

export async function registerWorkspaces(app: FastifyInstance, ctx: AppContext): Promise<void> {
  await registerDownloadTokens(app,ctx);
  app.get('/api/v1/workspaces', async (request, reply) => {
    workspaceActor(ctx, request);
    const rows = ctx.db.prepare("SELECT * FROM workspaces ORDER BY (id='default') DESC,name_key,id").all() as WorkspaceRow[];
    return send(request, reply, { items: rows.map(row=>dto(ctx,row)) });
  });
  app.post('/api/v1/workspaces', async (request, reply) => {
    const actor = workspaceActor(ctx, request, true);
    const body = objectBody(request.body);
    if (Object.keys(body).some(key => !['name','visibility','slug','downloadRateLimit','blockedIps'].includes(key))) fail(400, 'INVALID_REQUEST', '空间设置包含未知字段');
    const { name, nameKey } = workspaceName(body.name);
    const id = randomUUID(); const rootId = randomUUID(); const now = Date.now();
    const visibility=body.visibility??'private';if(visibility!=='public'&&visibility!=='private')fail(400,'INVALID_VISIBILITY','空间可见性无效');
    const rate=rateLimitValue(body.downloadRateLimit??0);const blocked=blockedIpsValue(body.blockedIps??[]);
    ctx.db.transaction(() => {
      const slug=body.slug===undefined?generatedSlug(ctx,name):slugValue(body.slug);
      ctx.db.prepare('INSERT INTO workspaces(id,name,name_key,root_id,created_at,updated_at,visibility,slug,download_rate_limit,blocked_ips_json) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, name, nameKey, rootId, now, now,visibility,slug,rate,JSON.stringify(blocked));
      const internalName = `.__workspace_${id}`;
      ctx.db.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,workspace_id,created_by,created_at,updated_at) VALUES (?,'root','folder',?,?,?,?,?,?)")
        .run(rootId, internalName, internalName, id, actor.id, now, now);
    }).immediate();
    ctx.audit(actor, 'workspace.create', 'workspace', id, request.id);
    return send(request, reply, dto(ctx,getWorkspace(ctx, id)), 201);
  });
  app.patch<{ Params: { id: string } }>('/api/v1/workspaces/:id', async (request, reply) => {
    const actor = workspaceActor(ctx, request, true);
    const current = getWorkspace(ctx, request.params.id);
    const body = objectBody(request.body);
    if (Object.keys(body).some(key => !['name','expectedRevision','visibility','slug','downloadRateLimit','blockedIps'].includes(key))) fail(400, 'INVALID_REQUEST', '空间设置包含未知字段');
    const expectedRevision = revisionValue(body.expectedRevision);
    const { name, nameKey } = workspaceName(body.name??current.name);
    const visibility=body.visibility??current.visibility;if(visibility!=='public'&&visibility!=='private')fail(400,'INVALID_VISIBILITY','空间可见性无效');
    const slug=body.slug===undefined?current.slug:slugValue(body.slug);
    const rate=rateLimitValue(body.downloadRateLimit??current.download_rate_limit);const blocked=blockedIpsValue(body.blockedIps??JSON.parse(current.blocked_ips_json));
    ctx.db.transaction(()=>{
      const updated = ctx.db.prepare('UPDATE workspaces SET name=?,name_key=?,visibility=?,slug=?,download_rate_limit=?,blocked_ips_json=?,policy_version=policy_version+?,revision=revision+1,updated_at=? WHERE id=? AND revision=?')
        .run(name,nameKey,visibility,slug,rate,JSON.stringify(blocked),visibility===current.visibility?0:1,Date.now(),current.id,expectedRevision);
      if (!updated.changes) fail(409, 'REVISION_CONFLICT', '空间设置已被修改，请刷新后重试');
      if(visibility!==current.visibility)ctx.db.prepare('UPDATE workspace_download_tokens SET revoked_at=? WHERE workspace_id=? AND revoked_at IS NULL').run(Date.now(),current.id);
    }).immediate();
    ctx.audit(actor, 'workspace.update', 'workspace', current.id, request.id);
    return send(request, reply, dto(ctx,getWorkspace(ctx, current.id)));
  });
}
