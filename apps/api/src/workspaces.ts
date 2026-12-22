import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from './context.js';
import { fail, objectBody, revisionValue, send } from './http.js';
import { validateName } from './files/shared.js';
import { getWorkspace, type WorkspaceRow } from './workspaces/shared.js';

const dto = (row: WorkspaceRow): Record<string, unknown> => ({ id: row.id, name: row.name, rootId: row.root_id, revision: row.revision,
  createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() });

const workspaceName = (value: unknown): ReturnType<typeof validateName> => validateName(typeof value === 'string' ? value.trim() : value);

function workspaceActor(ctx: AppContext, request: FastifyRequest, write = false): ReturnType<AppContext['auth']> {
  const actor = ctx.auth(request, write ? 'file:write' : 'file:read');
  if (actor.kind !== 'user') fail(403, 'FORBIDDEN', '空间管理需要团队账号登录');
  return actor;
}

export async function registerWorkspaces(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/v1/workspaces', async (request, reply) => {
    workspaceActor(ctx, request);
    const rows = ctx.db.prepare("SELECT id,name,root_id,revision,created_at,updated_at FROM workspaces ORDER BY (id='default') DESC,name_key,id").all() as WorkspaceRow[];
    return send(request, reply, { items: rows.map(dto) });
  });
  app.post('/api/v1/workspaces', async (request, reply) => {
    const actor = workspaceActor(ctx, request, true);
    const body = objectBody(request.body);
    if (Object.keys(body).some(key => key !== 'name')) fail(400, 'INVALID_REQUEST', '创建空间只接受名称');
    const { name, nameKey } = workspaceName(body.name);
    const id = randomUUID(); const rootId = randomUUID(); const now = Date.now();
    ctx.db.transaction(() => {
      ctx.db.prepare('INSERT INTO workspaces(id,name,name_key,root_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, name, nameKey, rootId, now, now);
      const internalName = `.__workspace_${id}`;
      ctx.db.prepare("INSERT INTO nodes(id,parent_id,kind,name,name_key,workspace_id,created_by,created_at,updated_at) VALUES (?,'root','folder',?,?,?,?,?,?)")
        .run(rootId, internalName, internalName, id, actor.id, now, now);
    }).immediate();
    ctx.audit(actor, 'workspace.create', 'workspace', id, request.id);
    return send(request, reply, dto(getWorkspace(ctx, id)), 201);
  });
  app.patch<{ Params: { id: string } }>('/api/v1/workspaces/:id', async (request, reply) => {
    const actor = workspaceActor(ctx, request, true);
    const current = getWorkspace(ctx, request.params.id);
    const body = objectBody(request.body);
    if (Object.keys(body).some(key => key !== 'name' && key !== 'expectedRevision')) fail(400, 'INVALID_REQUEST', '空间只支持修改名称');
    const expectedRevision = revisionValue(body.expectedRevision);
    const { name, nameKey } = workspaceName(body.name);
    const updated = ctx.db.prepare('UPDATE workspaces SET name=?,name_key=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?')
      .run(name, nameKey, Date.now(), current.id, expectedRevision);
    if (!updated.changes) fail(409, 'REVISION_CONFLICT', '空间名称已被修改，请刷新后重试');
    ctx.audit(actor, 'workspace.rename', 'workspace', current.id, request.id);
    return send(request, reply, dto(getWorkspace(ctx, current.id)));
  });
}
