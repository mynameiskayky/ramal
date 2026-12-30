import { DatabaseSync } from 'node:sqlite';

export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;

/** The only database surface the hub uses, so another synchronous SQLite can replace this one. */
export interface Sql {
  run(query: string, ...params: SqlValue[]): Row[];
  transaction<T>(fn: () => T): T;
  /** Leaves no copy of deleted data outside the main file. False when someone is reading: try later. */
  flush(): boolean;
}

const BUSY_MS = 5_000;

/** Each step runs once per file, in order. Never edit one that was released: add another. */
const MIGRATIONS = [
  `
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
`,
  // Approval. What had not started yet asks for it too.
  `
ALTER TABLE links ADD COLUMN trusted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN approved_at INTEGER;
ALTER TABLE tasks ADD COLUMN approved_by TEXT; -- 'owner', or 'trust' when the pair skips approval
ALTER TABLE tasks ADD COLUMN erased_at INTEGER;
ALTER TABLE tasks ADD COLUMN end_reason TEXT; -- when the hub ended it: denied, expired, timed_out or cancelled
UPDATE tasks SET approved_at = created_at, approved_by = 'trust' WHERE status <> 'pending';
UPDATE tasks SET status = 'awaiting_approval', receiver_notified = 0 WHERE status = 'pending';

-- The rule lives here too, because a hub from before it may still be running on this file.
CREATE TRIGGER tasks_need_approval AFTER INSERT ON tasks
WHEN NEW.status = 'pending' AND NEW.approved_at IS NULL
BEGIN
  UPDATE tasks SET status = 'awaiting_approval' WHERE id = NEW.id;
END;

CREATE TABLE owner_secrets (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL, -- 'code' or 'session'
  expires_at INTEGER NOT NULL
) STRICT;
`,
];

export function openSqlite(path: string): Sql {
  // The hub and the admin command open the same file, so each waits for the other's lock.
  const db = new DatabaseSync(path, { timeout: BUSY_MS });
  db.exec('PRAGMA journal_mode = WAL');
  // Deleted text is overwritten with zeros, not only forgotten.
  db.exec('PRAGMA secure_delete = ON');
  const sql: Sql = {
    flush() {
      db.exec('PRAGMA busy_timeout = 0');
      try {
        return db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()!.busy === 0;
      } finally {
        db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
      }
    },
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
  const upgraded = sql.transaction(() => {
    const done = Number(sql.run('PRAGMA user_version')[0]!.user_version);
    if (done > MIGRATIONS.length) throw new Error('this database was made by a newer Ramal. Update the hub.');
    for (const step of MIGRATIONS.slice(done)) db.exec(step);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    return done < MIGRATIONS.length;
  });
  if (upgraded) {
    try {
      // Older versions did not overwrite what they deleted. This rebuilds the file without those leftovers.
      db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      console.error('[ramal] the database is in use, so leftovers of deleted text may stay in the file.');
    }
  }
  return sql;
}
