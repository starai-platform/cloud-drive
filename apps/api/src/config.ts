import path from 'node:path';

export interface Config {
  nodeEnv: string; host: string; port: number; adminOrigin: string; downloadOrigin: string; trustProxy: string | false; cookieSecure: boolean;
  dataRoot: string; sqlitePath: string; logLevel: string; maxUploadBytes: number; rawArtifactMaxBytes: number; uploadPartBytes: number;
  uploadPartConcurrency: number; uploadGlobalConcurrency: number; assemblyConcurrency: number; uploadIdleTtlSeconds: number; uploadMaxTtlSeconds: number;
  minFreeDiskBytes: number; minFreeDiskPercent: number; trashRetentionDays: number; artifactEditions: string[]; artifactPlatforms: string[];
  logSourceDownload: string; logSourceAdmin: string; metricsPollSeconds: number; auditRetentionDays: number; monthlyTransferBudgetBytes: number;
  transferBudgetTimezone: string; backupLocalDir: string;
}
const numberValue = (env: NodeJS.ProcessEnv, key: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number => {
  const value = Number(env[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid configuration: ${key}`);
  return value;
};
const originValue = (value: string): string => {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value || url.username || url.password) throw new Error('Origin must be an HTTP(S) origin without a path');
  return value;
};
const listValue = (value: string): string[] => {
  const items = value.split(',').map(item => item.trim());
  if (!items.length || items.some(item => !/^[a-z0-9_-]+$/.test(item))) throw new Error('Invalid artifact allowlist');
  return items;
};
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const nodeEnv = env.NODE_ENV ?? 'development';
  const dataRoot = path.resolve(env.APP_DATA_ROOT ?? path.join(import.meta.dirname, '../../../data'));
  const adminOrigin = originValue(env.ADMIN_ORIGIN ?? 'http://127.0.0.1:5173');
  const downloadOrigin = originValue(env.DOWNLOAD_ORIGIN ?? 'http://127.0.0.1:7310');
  if(env.COOKIE_SECURE!==undefined&&!['true','false'].includes(env.COOKIE_SECURE))throw new Error('COOKIE_SECURE must be true or false');
  const cookieSecure = (env.COOKIE_SECURE ?? (nodeEnv === 'production' ? 'true' : 'false')) === 'true';
  if (nodeEnv === 'production' && (!cookieSecure || !adminOrigin.startsWith('https://') || !downloadOrigin.startsWith('https://') || new URL(adminOrigin).hostname === new URL(downloadOrigin).hostname)) throw new Error('Production requires separate HTTPS hosts and Secure cookies');
  new Intl.DateTimeFormat('en',{timeZone:env.TRANSFER_BUDGET_TIMEZONE??'Asia/Shanghai'}).format();
  if(numberValue(env,'UPLOAD_IDLE_TTL_SECONDS',86400,60)>numberValue(env,'UPLOAD_MAX_TTL_SECONDS',604800,60))throw new Error('Upload idle TTL cannot exceed maximum TTL');
  const sqlitePath = path.resolve(env.SQLITE_PATH ?? path.join(dataRoot, 'metadata/cloud-drive.db'));
  if (path.basename(sqlitePath) !== 'cloud-drive.db' || !sqlitePath.startsWith(`${dataRoot}${path.sep}`)) throw new Error('SQLite must be cloud-drive.db inside APP_DATA_ROOT');
  if (!['127.0.0.1', '::1'].includes(env.HOST ?? '127.0.0.1')) throw new Error('API must listen on loopback');
  return {
    nodeEnv, host: env.HOST ?? '127.0.0.1', port: numberValue(env, 'PORT', 7310, 1, 65535), adminOrigin, downloadOrigin,
    cookieSecure, trustProxy: env.TRUST_PROXY || false, dataRoot, sqlitePath, logLevel: env.LOG_LEVEL ?? 'info',
    maxUploadBytes: numberValue(env, 'MAX_UPLOAD_BYTES', 8589934592, 1, 8589934592), rawArtifactMaxBytes: numberValue(env, 'RAW_ARTIFACT_MAX_BYTES', 2147483648, 1, 2147483648),
    uploadPartBytes: numberValue(env, 'UPLOAD_PART_BYTES', 8388608, 1, 10485760), uploadPartConcurrency: numberValue(env, 'UPLOAD_PART_CONCURRENCY', 3, 1, 16),
    uploadGlobalConcurrency: numberValue(env, 'UPLOAD_GLOBAL_CONCURRENCY', 6, 1, 64), assemblyConcurrency: numberValue(env, 'ASSEMBLY_CONCURRENCY', 1, 1, 1),
    uploadIdleTtlSeconds: numberValue(env, 'UPLOAD_IDLE_TTL_SECONDS', 86400, 60), uploadMaxTtlSeconds: numberValue(env, 'UPLOAD_MAX_TTL_SECONDS', 604800, 60),
    minFreeDiskBytes: numberValue(env, 'MIN_FREE_DISK_BYTES', 10737418240), minFreeDiskPercent: numberValue(env, 'MIN_FREE_DISK_PERCENT', 10, 0, 90),
    trashRetentionDays: numberValue(env, 'TRASH_RETENTION_DAYS', 30, 1, 3650), artifactEditions: listValue(env.ARTIFACT_EDITIONS ?? 'general,zhangyuge'), artifactPlatforms: listValue(env.ARTIFACT_PLATFORMS ?? 'win,mac'),
    logSourceDownload: env.LOG_SOURCE_DOWNLOAD ?? '', logSourceAdmin: env.LOG_SOURCE_ADMIN ?? '', metricsPollSeconds: numberValue(env, 'METRICS_POLL_SECONDS', 10, 1),
    auditRetentionDays: numberValue(env, 'AUDIT_RETENTION_DAYS', 180, 1), monthlyTransferBudgetBytes: numberValue(env, 'MONTHLY_TRANSFER_BUDGET_BYTES', 0),
    transferBudgetTimezone: env.TRANSFER_BUDGET_TIMEZONE ?? 'Asia/Shanghai', backupLocalDir: path.resolve(env.BACKUP_LOCAL_DIR ?? path.join(dataRoot, 'backups'))
  };
}
