import { BlockList, isIP } from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { fail } from '../http.js';
import { nodePath } from '../files/shared.js';
import type { WorkspaceRow } from './shared.js';

export function slugValue(value: unknown): string {
  if (typeof value !== 'string') fail(400, 'INVALID_SLUG', '空间URL名称无效');
  const slug = value.normalize('NFC').trim().toLowerCase();
  if (!slug || Buffer.byteLength(slug) > 100 || !/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(slug)) fail(400, 'INVALID_SLUG', 'URL名称需以字母或数字开头，只能包含字母、数字、短横线和下划线，最多100字节');
  return slug;
}

export function generatedSlug(ctx: AppContext, name: string): string {
  const normalized = name.normalize('NFC').trim().toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^[-_]+|[-_]+$/g, '');
  let base = [...normalized].reduce((text, char) => Buffer.byteLength(text + char) <= 76 ? text + char : text, '') || 'space';
  if (!/^[\p{L}\p{N}]/u.test(base)) base = `space-${base}`;
  let candidate = base;
  for (let suffix = 2; ctx.db.prepare('SELECT 1 FROM workspaces WHERE slug=? COLLATE NOCASE').get(candidate); suffix += 1) candidate = `${base}-${suffix}`;
  return slugValue(candidate);
}

export function blockedIpsValue(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 200) fail(400, 'INVALID_IP_RULE', 'IP黑名单必须为最多200项的数组');
  const items = value.map((item: unknown) => {
    if (typeof item !== 'string') fail(400, 'INVALID_IP_RULE', 'IP黑名单条目无效');
    const rule = item.trim();
    const pieces = rule.split('/');
    const address = pieces[0] ?? '';
    const family = isIP(address);
    if (!family || pieces.length > 2 || (pieces.length === 2 && (!/^(0|[1-9][0-9]*)$/.test(pieces[1] ?? '') || Number(pieces[1]) > (family === 4 ? 32 : 128)))) fail(400, 'INVALID_IP_RULE', '请输入合法IPv4、IPv6或CIDR网段');
    return rule.toLowerCase();
  });
  return [...new Set(items)];
}

export function rateLimitValue(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1099511627776) fail(400, 'INVALID_RATE_LIMIT', '下载限速需为0到1TiB/s的整数字节数，0表示不限');
  return value;
}

export const baseDownloadUrl = (ctx: AppContext, workspace: WorkspaceRow): string => `${ctx.config.downloadOrigin}/d/${encodeURIComponent(workspace.slug)}`;
export const fileDownloadUrlForPath = (ctx: AppContext, workspace: WorkspaceRow, path: string): string =>
  `${baseDownloadUrl(ctx, workspace)}/${path.split('/').map(encodeURIComponent).join('/')}`;
export const fileDownloadUrl = (ctx: AppContext, workspace: WorkspaceRow, nodeId: string): string =>
  fileDownloadUrlForPath(ctx, workspace, nodePath(ctx,nodeId));

const policyCache = new WeakMap<AppContext, Map<string, BlockList>>();
function blockListFor(ctx: AppContext, workspace: WorkspaceRow): BlockList {
  const cache = policyCache.get(ctx) ?? new Map<string, BlockList>();
  policyCache.set(ctx, cache);
  const key = `${workspace.id}:${workspace.policy_version}:${workspace.blocked_ips_json}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const block = new BlockList();
  const rules = blockedIpsValue(JSON.parse(workspace.blocked_ips_json) as unknown);
  rules.forEach(rule => {
    const [address = '', prefix] = rule.split('/'); const family = isIP(address) === 4 ? 'ipv4' : 'ipv6';
    if (prefix === undefined) block.addAddress(address, family);
    else block.addSubnet(address, Number(prefix), family);
  });
  while (cache.size >= 256) { const oldest = cache.keys().next().value; if (oldest === undefined) break; cache.delete(oldest); }
  cache.set(key, block);
  return block;
}

export function enforceDownloadPolicy(ctx: AppContext, workspace: WorkspaceRow, request: FastifyRequest, reply: FastifyReply): void {
  const block = blockListFor(ctx, workspace);
  const rules = JSON.parse(workspace.blocked_ips_json) as unknown[];
  if(rules.length&&request.headers['x-cloud-drive-client-ip-status']==='unverified-proxy')fail(503,'CLIENT_IP_UNVERIFIED','当前代理尚未可信还原访客IP，无法应用空间IP黑名单',true);
  const address = request.ip; const family = isIP(address);
  if (!family || block.check(address, family === 4 ? 'ipv4' : 'ipv6')) fail(403, 'IP_BLOCKED', '当前IP不允许下载该空间文件');
  reply.header('X-Accel-Limit-Rate', String(workspace.download_rate_limit)).header('Cache-Control','private, no-store');
}
