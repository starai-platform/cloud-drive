export type Role = 'admin' | 'maintainer' | 'viewer';
export interface Workspace { id: string; name: string; rootId: string; revision: number; createdAt: string; updatedAt: string; visibility: 'public' | 'private'; slug: string; downloadRateLimit: number; blockedIps: string[]; downloadBaseUrl: string }
export type WorkspacePolicy = Pick<Workspace, 'visibility' | 'slug' | 'downloadRateLimit' | 'blockedIps'>;
export interface DownloadToken { id: string; label: string; nodeId: string | null; createdAt: string; expiresAt: string; revokedAt: string | null; ownerId: string; active: boolean }
export interface DownloadLink { url: string; expiresAt?: string }
export interface CreatedDownloadToken extends DownloadLink { id: string; token: string; expiresAt: string }
export interface User { id: string; username: string; role: Role; disabledAt?: string | null; createdAt?: string }
export interface Session { user: User; csrfToken: string }
export interface FileNode { id: string; workspaceId?: string; parentId: string | null; kind: 'file' | 'folder'; name: string; size: number | null; sha256?: string | null; revision: number; updatedAt: string; createdAt?: string; createdBy?: string; deletedAt?: string | null; trashGroup?: string; referenced?: boolean; publicUrl?: string | null; downloadUrl?: string | null; downloadRequiresToken?: boolean }
export interface FileList { items: FileNode[]; nextCursor?: string | null; breadcrumbs?: { id: string; name: string }[] }
export interface Capabilities { maxUploadBytes: number; rawArtifactMaxBytes: number; chunkSize: number; maxConcurrency: number; globalConcurrency: number; artifactEditions: string[]; artifactPlatforms: string[]; downloadOrigin: string; trashRetentionDays: number; clientIpStatus?: 'direct' | 'unverified-proxy' }
export interface ReceivedPart { index: number; partIndex?: number; sha256: string; size?: number }
export interface UploadSession { id: string; state?: string; chunkSize: number; partCount: number; maxConcurrency: number; expiresAt: string; receivedParts: ReceivedPart[]; receipt?: UploadReceipt }
export interface UploadReceipt { nodeId?: string; assetId?: string; size: number; sha256: string; publicUrl?: string }
export interface Job { id: string; state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'; type: string; result?: UploadReceipt | Record<string, unknown>; errorCode?: string; progress?: number }
export interface ArtifactItem { id?: string; objectKey: string; role: string; size: number; sha256: string; sha512?: string; required: boolean; assetId?: string | null; state?: string }
export interface Batch { id: string; revision?: string; externalRevision?: string; target: Record<string, string>; state: string; protected: boolean; createdAt: string; items?: ArtifactItem[]; verification?: Record<string, unknown> }
export interface Asset { id: string; objectKey: string; size: number; sha256: string; state: string; publicUrl?: string; url?: string; protectedUntil?: string | null }
export interface Token { id: string; label: string; displayPrefix: string; scopes: string[]; prefixes: string[]; expiresAt: string; revokedAt?: string | null }
export interface AuditEvent { id: number; actorId: string | null; actorType: string; action: string; resourceType: string; resourceId: string; result: string; createdAt: string; requestId: string }
export interface MetricPoint { date: string; bodyBytes: number; requests: number; totalBytes: number }
export interface Collector { collectedAt?: string | null; lastEventAt?: string | null; malformedLines: number; warnings: string[] }
export interface MetricsSummary { bodyBytes: number; totalBytes: number; requests: number; errors: number; lastCollectedAt?: string | null; series: MetricPoint[]; statuses: {status: number; requests: number}[]; collector: Collector; monthlyBudgetBytes: number | null; precision: 'hour' | 'day' }
export interface MaintenanceStatus { disk: { totalBytes: number; freeBytes: number; thresholdBytes: number; lowSpace: boolean; storedBytes: number; reservedBytes: number }; activeUploads: number; collector: Collector; lastBackup: {id: string; completedAt: string} | null; backupOverdue: boolean }
export interface MetricObject { objectKey: string; bodyBytes: number; totalBytes: number; requests: number; errors: number; success200: number; partial206: number; lastAccessAt?: string }
export interface Setting { key: string; value: unknown; revision: number }
