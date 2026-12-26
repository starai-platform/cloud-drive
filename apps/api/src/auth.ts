import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import argon2 from 'argon2';
import type Database from 'better-sqlite3';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ROLE_SCOPES, SCOPES, type Role } from '@cloud-drive/contracts';
import type { AppContext, Principal } from './context.js';
import { fail, objectBody, send, textValue } from './http.js';

type UserRow = {id: string; username: string; role: Role; password_hash: string; auth_version: number; disabled_at: number | null};
type SessionRow = UserRow & {token_hash: string; csrf_hash: string; session_version: number; expires_at: number; created_at: number; last_seen_at: number};
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
const csrfFor = (token: string): string => createHmac('sha256', token).update('cloud-drive:csrf:v1').digest('hex');
const cookieName = (ctx: AppContext): string => ctx.config.cookieSecure ? '__Host-cloud_drive_session' : 'cloud_drive_dev_session';
const publicUser = (user: UserRow): {id: string; username: string; role: Role} => ({id: user.id, username: user.username, role: user.role});
const safeEqual = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
// Sliding-session / last-used timestamps only need minute granularity; avoid one fsync-backed write per request.
const touchWindow = 60000;
const touchState = new WeakMap<AppContext, { sessions: Map<string, number>; tokens: Map<string, number> }>();
const touchMaps = (ctx: AppContext): { sessions: Map<string, number>; tokens: Map<string, number> } => {
  const existing = touchState.get(ctx);
  if (existing) return existing;
  const created = { sessions: new Map<string, number>(), tokens: new Map<string, number>() };
  touchState.set(ctx, created);
  return created;
};
const rememberTouch = (map: Map<string, number>, key: string, now: number): void => {
  map.delete(key); map.set(key, now);
  while (map.size > 5000) { const oldest = map.keys().next().value; if (oldest === undefined) break; map.delete(oldest); }
};
const roleValue = (value: unknown): Role => {
  if (value !== 'admin' && value !== 'maintainer' && value !== 'viewer') fail(400, 'INVALID_REQUEST', '角色无效');
  return value;
};
function validatePassword(value: unknown): string {
  const password = textValue(value, 1024);
  if (password.length < 12) fail(400, 'WEAK_PASSWORD', '密码至少需要 12 个字符');
  return password;
}
export async function createUser(db: Database.Database, username: string, password: string, role: Role = 'admin', authorize?:()=>void): Promise<string> {
  const name = textValue(username, 64).normalize('NFC');
  if (!/^[\p{L}\p{N}_.@-]{3,64}$/u.test(name)) fail(400, 'INVALID_REQUEST', '账号需为 3–64 个字母、数字或 _.@-');
  const passwordHash = await argon2.hash(validatePassword(password), {type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1});
  const id = randomUUID(); const now = Date.now();
  db.transaction(()=>{authorize?.();db.prepare('INSERT INTO users(id,username,username_key,password_hash,role,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id,name,name.toLowerCase(),passwordHash,role,now,now);}).immediate();
  return id;
}
function currentSession(ctx: AppContext, request: FastifyRequest): {row: SessionRow; token: string} {
  const token = request.cookies[cookieName(ctx)];
  if (!token || token.length !== 64) fail(401, 'UNAUTHENTICATED', '请先登录');
  const row = ctx.db.prepare(`SELECT u.*,s.token_hash,s.csrf_hash,s.auth_version AS session_version,s.expires_at,s.created_at,s.last_seen_at
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`).get(digest(token)) as SessionRow | undefined;
  const now = Date.now();
  if (!row || row.disabled_at || row.auth_version !== row.session_version || row.expires_at <= now || row.created_at + 604800000 <= now) fail(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
  // Throttle touch writes: a sliding session only needs minute-granularity persistence.
  const touched = touchMaps(ctx).sessions;
  if (now - (touched.get(row.token_hash) ?? 0) >= touchWindow || row.expires_at <= now + touchWindow) {
    ctx.db.prepare('UPDATE sessions SET last_seen_at=?,expires_at=? WHERE token_hash=?').run(now,Math.min(now+43200000,row.created_at+604800000),row.token_hash);
    rememberTouch(touched, row.token_hash, now);
  }
  return {row,token};
}
export function authenticate(ctx: AppContext, request: FastifyRequest, scope?: string, objectKey?: string): Principal {
  const authorization = request.headers.authorization;
  const principal = authorization ? bearerPrincipal(ctx, authorization) : sessionPrincipal(ctx, request);
  if (scope && !principal.scopes.includes(scope)) fail(403,'FORBIDDEN','当前账号或令牌没有此操作权限');
  if (objectKey && principal.kind === 'token' && !principal.prefixes.some(prefix => objectKey.startsWith(prefix))) fail(403,'FORBIDDEN','令牌不允许操作此路径');
  return principal;
}
function sessionPrincipal(ctx: AppContext, request: FastifyRequest): Principal {
  const {row} = currentSession(ctx,request);
  if (!['GET','HEAD','OPTIONS'].includes(request.method)) {
    const csrf = request.headers['x-csrf-token'];
    if (request.headers.origin !== ctx.config.adminOrigin || typeof csrf !== 'string' || !safeEqual(digest(csrf),row.csrf_hash)) fail(403,'CSRF_INVALID','请求来源或 CSRF 校验失败');
  }
  return {id: row.id, role: row.role, kind: 'user', scopes: [...ROLE_SCOPES[row.role]], prefixes: []};
}
function bearerPrincipal(ctx: AppContext, authorization: string): Principal {
  if (!/^Bearer [A-Za-z0-9_-]{43,128}$/.test(authorization)) fail(401,'UNAUTHENTICATED','令牌无效');
  const row = ctx.db.prepare(`SELECT t.*,u.role,u.auth_version,u.disabled_at FROM api_tokens t JOIN users u ON u.id=t.owner_id WHERE t.token_hash=?`).get(digest(authorization.slice(7))) as
    {id:string;owner_id:string;role:Role;scopes_json:string;prefixes_json:string;revoked_at:number|null;expires_at:number;disabled_at:number|null;auth_version:number;owner_auth_version:number} | undefined;
  if (!row || row.revoked_at || row.disabled_at || row.expires_at <= Date.now() || row.auth_version !== row.owner_auth_version) fail(401,'UNAUTHENTICATED','令牌已过期或撤销');
  const touched = touchMaps(ctx).tokens; const now = Date.now();
  if (now - (touched.get(row.id) ?? 0) >= touchWindow) {
    ctx.db.prepare('UPDATE api_tokens SET last_used_at=? WHERE id=?').run(now,row.id);
    rememberTouch(touched, row.id, now);
  }
  const scopes = (JSON.parse(row.scopes_json) as string[]).filter(scope => ROLE_SCOPES[row.role].some(allowed => allowed === scope));
  return {id:row.owner_id,role:row.role,kind:'token',tokenId:row.id,scopes,prefixes:JSON.parse(row.prefixes_json) as string[]};
}
export async function registerAuth(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const failures = new Map<string,{count:number;until:number}>();
  const failureWindow = 60000; const maxFailures = 5; const maxEntries = 10000; const maxVerifications = 4;
  let activeVerifications = 0;
  // Bounded table: evict the oldest entry instead of refusing every login once the table is large.
  const recordFailure = (key: string, now: number): void => {
    const previous = failures.get(key);
    const count = (previous && previous.until > now ? previous.count : 0) + 1;
    failures.delete(key);
    failures.set(key, { count, until: now + failureWindow });
    while (failures.size > maxEntries) { const oldest = failures.keys().next().value; if (oldest === undefined) break; failures.delete(oldest); }
  };
  const isLimited = (key: string, now: number): boolean => {
    const entry = failures.get(key);
    if (!entry) return false;
    if (entry.until <= now) { failures.delete(key); return false; }
    return entry.count >= maxFailures;
  };
  // argon2id uses 64 MiB per verification; cap concurrent work so login bursts cannot exhaust memory.
  const verifyPassword = async (hash: string, password: string): Promise<boolean> => {
    if (activeVerifications >= maxVerifications) fail(503, 'AUTH_BUSY', '登录验证繁忙，请稍后重试', true);
    activeVerifications += 1;
    try { return await argon2.verify(hash, password).catch(() => false); }
    finally { activeVerifications -= 1; }
  };
  const dummyPasswordHash=await argon2.hash(randomBytes(32),{type:argon2.argon2id,memoryCost:65536,timeCost:3,parallelism:1});
  app.post('/api/v1/auth/login', async (request,reply) => {
    if (request.headers.origin !== ctx.config.adminOrigin) fail(403,'CSRF_INVALID','登录请求来源不可信');
    const body = objectBody(request.body); const username = textValue(body.username,64).normalize('NFC'); const password = textValue(body.password,1024);
    const usernameKey = username.toLowerCase(); const now=Date.now();
    const ipKey = `ip:${request.ip}`;
    const user = ctx.db.prepare('SELECT * FROM users WHERE username_key=?').get(usernameKey) as UserRow|undefined;
    // Per-IP throttling only: a username bucket would let anyone lock a known account (e.g. admin) from any IP.
    if (isLimited(ipKey, now)) fail(429,'RATE_LIMITED','尝试次数过多，请一分钟后重试',true);
    const valid = await verifyPassword(user?.password_hash ?? dummyPasswordHash, password);
    if (!user || !valid || user.disabled_at) {
      recordFailure(ipKey, now);
      ctx.audit(null,'auth.login','user',username,request.id,{result:'denied'});
      fail(401,'INVALID_CREDENTIALS','账号或密码错误');
    }
    failures.delete(ipKey);
    const token=randomBytes(32).toString('hex'); const csrfToken=csrfFor(token);
    ctx.db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)').run(digest(token),user.id,user.auth_version,digest(csrfToken),now,now+43200000,now);
    reply.setCookie(cookieName(ctx),token,{path:'/',httpOnly:true,secure:ctx.config.cookieSecure,sameSite:'lax',maxAge:604800});
    ctx.audit({id:user.id,role:user.role,kind:'user',scopes:[],prefixes:[]},'auth.login','user',user.id,request.id);
    return send(request,reply,{user:publicUser(user),csrfToken});
  });
  app.get('/api/v1/auth/me',async(request,reply)=>{ const {row,token}=currentSession(ctx,request); return send(request,reply,{user:publicUser(row),csrfToken:csrfFor(token)}); });
  app.post('/api/v1/auth/logout',async(request,reply)=>{
    const actor=ctx.auth(request); const {row}=currentSession(ctx,request);
    ctx.db.prepare('DELETE FROM sessions WHERE token_hash=?').run(row.token_hash);
    reply.clearCookie(cookieName(ctx),{path:'/'}); ctx.audit(actor,'auth.logout','user',actor.id,request.id); return reply.code(204).send();
  });
  app.put('/api/v1/auth/password',async(request,reply)=>{
    const actor=ctx.auth(request); if(actor.kind!=='user') fail(403,'FORBIDDEN','请通过账号会话修改密码');
    const body=objectBody(request.body); const user=ctx.db.prepare('SELECT * FROM users WHERE id=?').get(actor.id) as UserRow;
    const passwordKey=`password:${actor.id}`; const now=Date.now();
    if(isLimited(passwordKey,now)) fail(429,'RATE_LIMITED','尝试次数过多，请一分钟后重试',true);
    if(!await verifyPassword(user.password_hash,textValue(body.currentPassword,1024))){recordFailure(passwordKey,now);ctx.audit(actor,'auth.password','user',actor.id,request.id,{result:'denied'});fail(403,'INVALID_CREDENTIALS','当前密码错误');}
    failures.delete(passwordKey);
    const hash=await argon2.hash(validatePassword(body.newPassword),{type:argon2.argon2id,memoryCost:65536,timeCost:3,parallelism:1});
    ctx.auth(request);
    ctx.db.transaction(()=>{ctx.db.prepare('UPDATE users SET password_hash=?,auth_version=auth_version+1,updated_at=? WHERE id=?').run(hash,Date.now(),actor.id);ctx.db.prepare('DELETE FROM sessions WHERE user_id=?').run(actor.id);}).immediate();
    reply.clearCookie(cookieName(ctx),{path:'/'}); ctx.audit(actor,'auth.password','user',actor.id,request.id); return send(request,reply,{reauthenticate:true});
  });
  app.get('/api/v1/users',async(request,reply)=>{ctx.auth(request,'admin');const rows=ctx.db.prepare('SELECT id,username,role,disabled_at AS disabledAt,created_at AS createdAt FROM users ORDER BY created_at,id').all() as {id:string;username:string;role:Role;disabledAt:number|null;createdAt:number}[];return send(request,reply,{items:rows.map(row=>({...row,createdAt:new Date(row.createdAt).toISOString(),disabledAt:row.disabledAt?new Date(row.disabledAt).toISOString():null}))});});
  app.post('/api/v1/users',async(request,reply)=>{const actor=ctx.auth(request,'admin');const body=objectBody(request.body);const id=await createUser(ctx.db,textValue(body.username,64),validatePassword(body.password),roleValue(body.role),()=>ctx.auth(request,'admin'));ctx.audit(actor,'user.create','user',id,request.id);return send(request,reply,{id},201);});
  app.patch<{Params:{id:string}}>('/api/v1/users/:id',async(request,reply)=>{
    const actor=ctx.auth(request,'admin'); const body=objectBody(request.body); const user=ctx.db.prepare('SELECT * FROM users WHERE id=?').get(request.params.id) as UserRow|undefined;
    if(!user) fail(404,'NOT_FOUND','用户不存在');
    const role=body.role===undefined?user.role:roleValue(body.role); if(body.disabled!==undefined&&typeof body.disabled!=='boolean') fail(400,'INVALID_REQUEST','disabled 必须为布尔值');
    const disabled=body.disabled===undefined?user.disabled_at:(body.disabled?Date.now():null);
    ctx.db.transaction(()=>{
      if(user.role==='admin'&&!user.disabled_at&&(role!=='admin'||disabled!==null)) {
        const count=ctx.db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='admin' AND disabled_at IS NULL").get() as {count:number};
        if(count.count<=1) fail(409,'LAST_ADMIN','至少保留一个启用的管理员');
      }
      ctx.db.prepare('UPDATE users SET role=?,disabled_at=?,auth_version=auth_version+1,updated_at=? WHERE id=?').run(role,disabled,Date.now(),user.id);
    }).immediate();ctx.audit(actor,'user.update','user',user.id,request.id);return send(request,reply,{id:user.id});
  });
  app.get('/api/v1/tokens',async(request,reply)=>{ctx.auth(request,'admin');const rows=ctx.db.prepare('SELECT id,label,display_prefix AS displayPrefix,scopes_json AS scopes,prefixes_json AS prefixes,expires_at AS expiresAt,revoked_at AS revokedAt FROM api_tokens ORDER BY created_at DESC').all() as {id:string;label:string;displayPrefix:string;scopes:string;prefixes:string;expiresAt:number;revokedAt:number|null}[];return send(request,reply,{items:rows.map(row=>({...row,scopes:JSON.parse(row.scopes) as string[],prefixes:JSON.parse(row.prefixes) as string[],expiresAt:new Date(row.expiresAt).toISOString(),revokedAt:row.revokedAt?new Date(row.revokedAt).toISOString():null}))});});
  app.post('/api/v1/tokens',async(request,reply)=>{
    const actor=ctx.auth(request,'admin');const body=objectBody(request.body); const label=textValue(body.label,100);
    const scopes=body.scopes;const prefixes=body.prefixes;
    if(!Array.isArray(scopes)||!scopes.length||scopes.some(value=>typeof value!=='string'||value==='admin'||!SCOPES.some(scope=>scope===value))||scopes.length>6) fail(400,'INVALID_REQUEST','令牌权限无效');
    if(!Array.isArray(prefixes)||!prefixes.length||prefixes.length>20||prefixes.some(value=>typeof value!=='string'||!ctx.config.artifactEditions.some(edition=>ctx.config.artifactPlatforms.some(platform=>value===`${edition}/${platform}/`)))) fail(400,'INVALID_REQUEST','选择允许的品牌/平台前缀');
    const expires=body.expiresAt===undefined?Date.now()+2592000000:Date.parse(String(body.expiresAt));
    if(!Number.isFinite(expires)||expires<=Date.now()||expires>Date.now()+31622400000) fail(400,'INVALID_REQUEST','到期日应在一年以内');
    const token=randomBytes(32).toString('base64url');const id=randomUUID(); const user=ctx.db.prepare('SELECT auth_version FROM users WHERE id=?').get(actor.id) as {auth_version:number};
    ctx.db.prepare('INSERT INTO api_tokens(id,token_hash,display_prefix,label,owner_id,scopes_json,prefixes_json,expires_at,created_at,owner_auth_version) VALUES (?,?,?,?,?,?,?,?,?,?)').run(id,digest(token),token.slice(0,8),label,actor.id,JSON.stringify(scopes),JSON.stringify(prefixes),expires,Date.now(),user.auth_version);
    ctx.audit(actor,'token.create','token',id,request.id);return send(request,reply,{id,token,expiresAt:new Date(expires).toISOString()},201);
  });
  app.delete<{Params:{id:string}}>('/api/v1/tokens/:id',async(request,reply)=>{const actor=ctx.auth(request,'admin');const result=ctx.db.prepare('UPDATE api_tokens SET revoked_at=? WHERE id=?').run(Date.now(),request.params.id);if(!result.changes)fail(404,'NOT_FOUND','令牌不存在');ctx.audit(actor,'token.revoke','token',request.params.id,request.id);return reply.code(204).send();});
}
