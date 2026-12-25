export type Role = 'admin' | 'maintainer' | 'viewer';
export interface User { id: string; username: string; role: Role }
export type ApiResponse<T> = { ok: true; data: T; requestId: string } | { ok: false; error: { code: string; message: string; retryable: boolean }; requestId: string };
export const SCOPES = ['file:read', 'file:write', 'file:delete', 'artifact:read', 'artifact:write', 'metrics:read', 'admin'] as const;
export type Scope = typeof SCOPES[number];
export const ROLE_SCOPES: Record<Role, readonly Scope[]> = {
  admin: SCOPES,
  maintainer: ['file:read', 'file:write', 'file:delete', 'artifact:read', 'artifact:write', 'metrics:read'],
  viewer: ['file:read', 'artifact:read', 'metrics:read']
};
export interface FileNode { id: string; parentId: string | null; kind: 'file' | 'folder'; name: string; size: number | null; sha256: string | null; revision: number; createdAt: string; updatedAt: string; referenced: boolean; publicUrl?: string | null;downloadUrl?:string|null;downloadRequiresToken?:boolean }
export interface Workspace { id: string; name: string; rootId: string; revision: number; createdAt: string; updatedAt: string;
  visibility:'public'|'private';slug:string;downloadRateLimit:number;blockedIps:string[];downloadBaseUrl:string;policyVersion:number }
