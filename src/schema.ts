const MESSAGES = `
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  sender TEXT,
  sender_name TEXT,
  timestamp INTEGER NOT NULL,
  direction TEXT NOT NULL,
  body TEXT,
  attachment_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  view_once INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  read_at INTEGER,
  ingested_at INTEGER NOT NULL
)`;

export function migrate(sql: SqlStorage): boolean {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      generation INTEGER NOT NULL DEFAULT 0,
      content_sha256 TEXT,
      pending_epoch INTEGER NOT NULL DEFAULT 0,
      committed_epoch INTEGER NOT NULL DEFAULT 0,
      account TEXT,
      account_aci TEXT,
      account_number TEXT,
      device_name TEXT,
      linked_at INTEGER,
      last_receive_at INTEGER,
      last_snapshot_at INTEGER,
      state_warning TEXT,
      last_error TEXT,
      boot_id TEXT,
      link_pending INTEGER NOT NULL DEFAULT 0,
      send_window_start INTEGER,
      send_count INTEGER NOT NULL DEFAULT 0
    )
  `);
  sql.exec("INSERT INTO meta (id) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM meta WHERE id = 1)");
  sql.exec(MESSAGES);
  sql.exec("CREATE INDEX IF NOT EXISTS messages_conversation ON messages (conversation_id, timestamp DESC, id DESC)");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      peer TEXT NOT NULL,
      last_timestamp INTEGER NOT NULL,
      unread INTEGER NOT NULL DEFAULT 0
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS contacts (
      recipient TEXT PRIMARY KEY,
      number TEXT,
      uuid TEXT,
      username TEXT,
      name TEXT,
      profile_name TEXT,
      blocked INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS groups (
      group_id TEXT PRIMARY KEY,
      name TEXT,
      description TEXT,
      member_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )
  `);
  try {
    sql.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        body,
        sender,
        sender_name,
        conversation_id,
        content='messages',
        content_rowid='id'
      )
    `);
    sql.exec(`
      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, body, sender, sender_name, conversation_id)
        VALUES (new.id, new.body, new.sender, new.sender_name, new.conversation_id);
      END
    `);
    sql.exec(`
      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, body, sender, sender_name, conversation_id)
        VALUES ('delete', old.id, old.body, old.sender, old.sender_name, old.conversation_id);
      END
    `);
    sql.exec(`
      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, body, sender, sender_name, conversation_id)
        VALUES ('delete', old.id, old.body, old.sender, old.sender_name, old.conversation_id);
        INSERT INTO messages_fts(rowid, body, sender, sender_name, conversation_id)
        VALUES (new.id, new.body, new.sender, new.sender_name, new.conversation_id);
      END
    `);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "fts unavailable";
    console.log(JSON.stringify({ event: "fts_unavailable", message }));
    return false;
  }
}

export const CHATS_SQL = `
SELECT
  c.id AS conversation_id,
  c.kind AS kind,
  c.peer AS peer,
  c.last_timestamp AS last_timestamp,
  c.unread AS unread,
  COALESCE(g.name, ct.name, ct.profile_name, c.peer) AS title,
  m.id AS id,
  m.body AS body,
  m.direction AS direction,
  COALESCE(m.deleted, 0) AS deleted,
  COALESCE(m.view_once, 0) AS view_once,
  COALESCE(m.attachment_count, 0) AS attachment_count,
  m.expires_at AS expires_at
FROM conversations c
LEFT JOIN groups g ON c.kind = 'group' AND g.group_id = c.peer
LEFT JOIN contacts ct ON ct.recipient = (
  SELECT recipient FROM contacts
  WHERE recipient = c.peer OR uuid = c.peer OR number = c.peer
  LIMIT 1
)
LEFT JOIN messages m ON m.id = (
  SELECT id FROM messages
  WHERE conversation_id = c.id
  ORDER BY timestamp DESC, id DESC
  LIMIT 1
)
WHERE (? = '' OR c.id LIKE ? ESCAPE '\\' OR c.peer LIKE ? ESCAPE '\\' OR COALESCE(g.name, ct.name, ct.profile_name, '') LIKE ? ESCAPE '\\')
ORDER BY c.last_timestamp DESC
LIMIT ?
`;
