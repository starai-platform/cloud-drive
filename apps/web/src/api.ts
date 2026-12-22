export interface ApiError extends Error { code?: string; requestId?: string; status?: number }
type Envelope<T> = { ok: true; data: T; requestId: string } | { ok: false; error: { code: string; message: string }; requestId: string };

export async function request<T>(path: string, options: RequestInit = {}, csrfToken = ''): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && typeof options.body === 'string') headers.set('Content-Type', 'application/json');
  if (!['GET', 'HEAD'].includes(options.method ?? 'GET') && csrfToken) headers.set('X-CSRF-Token', csrfToken);
  const response = await fetch(`/api/v1${path}`, { ...options, headers, credentials: 'same-origin' });
  if (response.status === 204) return undefined as T;
  const contentType = response.headers.get('content-type');
  if (!contentType?.includes('application/json')) throw Object.assign(new Error('服务暂时不可用，请稍后重试'), { status: response.status });
  const envelope: Envelope<T> = await response.json();
  if (!envelope.ok) throw Object.assign(new Error(envelope.error.message), { code: envelope.error.code, requestId: envelope.requestId, status: response.status });
  if (!response.ok) throw Object.assign(new Error('请求失败'), { status: response.status, requestId: envelope.requestId });
  return envelope.data;
}

export const json = (value: unknown): string => JSON.stringify(value);
export const errorMessage = (error: unknown): string => error instanceof Error ? error.message : '请求失败，请稍后重试';
