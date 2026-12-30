-- The schema released with delivery 2, before user_version was used.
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

INSERT INTO agents VALUES ('me', 'x', '["receive_tasks"]', NULL, NULL), ('dev', 'x', '["receive_tasks"]', NULL, NULL);
INSERT INTO links VALUES ('me', 'dev');
INSERT INTO tasks (id, from_agent, to_agent, text, status, conversation_id, hop, created_at, updated_at) VALUES
  ('waiting', 'me', 'dev', 'A', 'pending', 'waiting', 1, 1000, 1000),
  ('running', 'me', 'dev', 'B', 'in_progress', 'running', 1, 1000, 1000),
  ('finished', 'me', 'dev', 'C', 'done', 'finished', 1, 1000, 1000);
