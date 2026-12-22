import type { FastifyReply, FastifyRequest } from 'fastify';
export function fail(status: number, code: string, message: string, retryable = false): never {
  throw Object.assign(new Error(message), { statusCode: status, code, retryable });
}
export function send(request: FastifyRequest, reply: FastifyReply, data: unknown, status = 200): FastifyReply {
  return reply.code(status).send({ ok: true, data, requestId: request.id });
}
export function objectBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'INVALID_REQUEST', '请求格式不正确');
  return value as Record<string, unknown>;
}
export function textValue(value: unknown, max = 180): string {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > max) fail(400, 'INVALID_REQUEST', '文本字段不正确');
  return value;
}
export function revisionValue(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) fail(400, 'INVALID_REQUEST', '需要有效的 expectedRevision');
  return value;
}
