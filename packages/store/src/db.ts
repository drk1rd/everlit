import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrations } from './migrations.generated.js';
import * as schema from './schema.js';

export type Db = BetterSQLite3Database<typeof schema>;

export interface OpenedDatabase {
  db: Db;
  sqlite: Database.Database;
}

/**
 * Open (creating if needed) the Everlit database and apply pending migrations.
 * Pass ':memory:' for tests.
 */
export function openDatabase(file: string): OpenedDatabase {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const sqlite = new Database(file);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  migrate(sqlite);
  return { db: drizzle(sqlite, { schema }), sqlite };
}

/** Apply embedded drizzle-kit migrations in order, each in its own transaction. */
export function migrate(sqlite: Database.Database): string[] {
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS __everlit_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`,
  );
  const applied = new Set(
    sqlite
      .prepare('SELECT name FROM __everlit_migrations')
      .all()
      .map((r) => (r as { name: string }).name),
  );
  const ran: string[] = [];
  for (const m of migrations) {
    if (applied.has(m.name)) continue;
    const statements = m.sql
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    sqlite.transaction(() => {
      for (const s of statements) sqlite.exec(s);
      sqlite
        .prepare('INSERT INTO __everlit_migrations (name, applied_at) VALUES (?, ?)')
        .run(m.name, new Date().toISOString());
    })();
    ran.push(m.name);
  }
  return ran;
}
