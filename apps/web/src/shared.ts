export function formatBytes(bytes: number | null | undefined, binary = false): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  const base = binary ? 1024 : 1000;
  const labels = binary ? ['B', 'KiB', 'MiB', 'GiB', 'TiB'] : ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = bytes > 0 ? Math.min(Math.floor(Math.log(bytes) / Math.log(base)), labels.length - 1) : 0;
  return `${(bytes / base ** index).toLocaleString('zh-CN', { maximumFractionDigits: index ? 2 : 0 })} ${labels[index]}`;
}
export const formatDate = (value: string | number | null | undefined): string => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
export const roleLabel = (role: string): string => ({ admin: '管理员', maintainer: '维护者', viewer: '查看者' })[role] ?? role;
export const stateLabel = (state: string): string => ({ draft: '草稿', validating: '校验中', ready: '文件就绪', failed: '失败', archived: '已归档', retired: '已退役', completed: '已完成', uploading: '上传中', assembling: '合并中', verifying: '校验中', created: '等待上传', cancelled: '已取消', expired: '已过期', queued: '排队中', running: '执行中', succeeded: '已完成', paused: '已暂停', reselect: '请重新选择原文件' })[state] ?? state;
export function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
