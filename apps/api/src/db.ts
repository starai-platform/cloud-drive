import Database from 'better-sqlite3';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Config } from './config.js';
export function migrateDatabase(db: Database.Database): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at INTEGER NOT NULL)');
  const directory = path.resolve(import.meta.dirname, '../../../database/migrations');
  const files = readdirSync(directory).filter(name => /^\d+.*\.sql$/.test(name)).sort();
  const applied = db.prepare('SELECT version,sha256 FROM schema_migrations').all() as {version: string; sha256: string}[];
  if (applied.some(row => !files.includes(row.version))) throw new Error('Database schema is newer than this application');
  for (const name of files) {
    const sql = readFileSync(path.join(directory, name), 'utf8');
    const digest = createHash('sha256').update(sql).digest('hex');
    const old = applied.find(row => row.version === name);
    if (old && old.sha256 !== digest) throw new Error(`Migration checksum changed: ${name}`);
    if (old) continue;
    db.transaction(() => { db.exec(sql); db.prepare('INSERT INTO schema_migrations VALUES (?,?,?)').run(name, digest, Date.now()); }).immediate();
  }
}
export function openDatabase(config: Config): Database.Database {
  mkdirSync(path.dirname(config.sqlitePath), { recursive: true });
  const db = new Database(config.sqlitePath);
  // Default stays FULL; NORMAL is opt-in through SQLITE_SYNCHRONOUS for operators who accept WAL's durability trade-off.
  db.pragma('foreign_keys = ON'); db.pragma('journal_mode = WAL'); db.pragma(`synchronous = ${config.sqliteSynchronous === 'NORMAL' ? 'NORMAL' : 'FULL'}`); db.pragma('busy_timeout = 5000');
  return db;
}
export function verifyDatabaseMigrations(db: Database.Database): void {
  const directory = path.resolve(import.meta.dirname, '../../../database/migrations');
  const files = readdirSync(directory).filter(name => /^\d+.*\.sql$/.test(name)).sort();
  const applied = db.prepare('SELECT version,sha256 FROM schema_migrations ORDER BY version').all() as {version:string;sha256:string}[];
  if (applied.length !== files.length || files.some((name,index) => applied[index]?.version !== name || applied[index]?.sha256 !== createHash('sha256').update(readFileSync(path.join(directory,name))).digest('hex'))) throw new Error('Database migration required or checksum mismatch: npm run db:migrate');
}
