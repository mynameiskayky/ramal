import { DatabaseSync } from 'node:sqlite';

export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

/** The only database surface the hub uses, so another synchronous SQLite can replace this one. */
export interface Sql {
  run(query: string, ...params: SqlValue[]): Row[];
  transaction<T>(fn: () => T): T;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE
) STRICT;

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  capabilities TEXT NOT NULL,
  connector_id TEXT REFERENCES connectors (id),
  token_hash TEXT UNIQUE
) STRICT;

CREATE TABLE IF NOT EXISTS links (
  from_agent TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  PRIMARY KEY (from_agent, to_agent)
) STRICT;

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  from_agent TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  reply_to TEXT,
  conversation_id TEXT NOT NULL,
  hop INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  accepted_at INTEGER,
  accepted_by TEXT,
  receiver_notified INTEGER NOT NULL DEFAULT 0,
  sender_notified INTEGER NOT NULL DEFAULT 0 -- 0: new result, 1: announced, 2: read
) STRICT;

CREATE TABLE IF NOT EXISTS task_keys (
  from_agent TEXT NOT NULL,
  key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  PRIMARY KEY (from_agent, key)
) STRICT;

CREATE INDEX IF NOT EXISTS tasks_received ON tasks (to_agent, status, created_at);
CREATE INDEX IF NOT EXISTS tasks_conversation ON tasks (conversation_id);
CREATE INDEX IF NOT EXISTS tasks_sent ON tasks (from_agent, status, updated_at);
`;

export function openSqlite(path: string): Sql {
  // The hub and the admin command open the same file, so each waits for the other's lock.
  const db = new DatabaseSync(path, { timeout: 5_000 });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(SCHEMA);
  return {
    run: (query, ...params) => db.prepare(query).all(...params).map((row) => ({ ...row }) as Row),
    transaction: (fn) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const value = fn();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
