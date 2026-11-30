CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  conversation_type TEXT NOT NULL,
  sender TEXT,
  sender_name TEXT,
  body TEXT,
  timestamp INTEGER NOT NULL,
  direction TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL,
  quote_json TEXT,
  attachments_json TEXT,
  inserted_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages (timestamp DESC);

CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  number TEXT,
  name TEXT,
  profile_name TEXT,
  username TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  name TEXT,
  description TEXT,
  members_json TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  title TEXT,
  last_message_at INTEGER,
  last_preview TEXT,
  unread_count INTEGER NOT NULL DEFAULT 0
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED,
  body,
  sender_name
);
