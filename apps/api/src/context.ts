import type Database from 'better-sqlite3';
import type { FastifyRequest } from 'fastify';
import type { Config } from './config.js';
export interface Principal { id: string; role: 'admin' | 'maintainer' | 'viewer'; kind: 'user' | 'token'; tokenId?: string; scopes: string[]; prefixes: string[] }
export interface AppContext {
  db: Database.Database; config: Config;
  auth(request: FastifyRequest, scope?: string, objectKey?: string): Principal;
  audit(principal: Principal | null, action: string, resourceType: string, resourceId: string, requestId: string, details?: Record<string, unknown>): void;
}
