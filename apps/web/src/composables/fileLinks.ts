import { useSession } from '../stores/session';
import { useWorkspace } from '../stores/workspace';
import { json } from '../api';
import type { CreatedDownloadToken, DownloadLink, FileNode } from '../types';

export function useFileLinks() {
  const session = useSession();
  const workspace = useWorkspace();
  function url(item: FileNode): string {
    if (item.kind === 'folder') return workspace.fileUrl(item.id, item.workspaceId);
    return item.downloadUrl || new URL(`/api/v1/files/${encodeURIComponent(item.id)}/content`, location.origin).href;
  }
  function requiresToken(item: FileNode): boolean {
    return item.kind === 'file' && item.downloadRequiresToken !== false;
  }
  async function resolve(item: FileNode, expiresInSeconds = 86400): Promise<DownloadLink> {
    if (!requiresToken(item)) return { url: url(item) };
    const workspaceId = item.workspaceId ?? workspace.selectedId;
    if (!workspaceId) throw new Error('文件的空间信息不可用，请刷新后重试');
    return session.api<CreatedDownloadToken>(`/workspaces/${encodeURIComponent(workspaceId)}/download-tokens`, { method: 'POST', body: json({ nodeId: item.id, label: `文件分享：${item.name}`.slice(0, 100), expiresInSeconds }) });
  }
  return { url, requiresToken, resolve };
}
