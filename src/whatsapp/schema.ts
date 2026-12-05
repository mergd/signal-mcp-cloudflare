export function migrate(sql: SqlStorage): boolean {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      linked INTEGER NOT NULL DEFAULT 0,
      account_jid TEXT,
      account_name TEXT,
      last_receive_at INTEGER,
      last_error TEXT,
      send_window_start INTEGER,
      send_count INTEGER NOT NULL DEFAULT 0
    )
  `);
  sql.exec("INSERT INTO meta (id) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM meta WHERE id = 1)");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS auth (
      name TEXT PRIMARY KEY,
      payload BLOB NOT NULL
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      kind TEXT NOT NULL,
      unread INTEGER NOT NULL DEFAULT 0,
      last_timestamp INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS contacts (
      jid TEXT PRIMARY KEY,
      phone TEXT,
      name TEXT,
      notify TEXT,
      verified_name TEXT,
      updated_at INTEGER NOT NULL
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      chat_jid TEXT NOT NULL,
      wa_id TEXT NOT NULL,
      sender_jid TEXT,
      sender_name TEXT,
      timestamp INTEGER NOT NULL,
      direction TEXT NOT NULL,
      body TEXT,
      kind TEXT NOT NULL,
      quoted_id TEXT,
      from_me INTEGER NOT NULL,
      participant TEXT,
      expires_at INTEGER,
      ingested_at INTEGER NOT NULL
    )
  `);
  sql.exec("CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat_jid, timestamp DESC, id DESC)");
  sql.exec("CREATE INDEX IF NOT EXISTS messages_time ON messages (timestamp DESC, id DESC)");
  try {
    sql.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        body,
        sender_jid,
        sender_name,
        chat_jid,
        content='messages',
        content_rowid='id'
      )
    `);
    sql.exec(`
      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, body, sender_jid, sender_name, chat_jid)
        VALUES (new.id, new.body, new.sender_jid, new.sender_name, new.chat_jid);
      END
    `);
    sql.exec(`
      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, body, sender_jid, sender_name, chat_jid)
        VALUES ('delete', old.id, old.body, old.sender_jid, old.sender_name, old.chat_jid);
      END
    `);
    sql.exec(`
      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, body, sender_jid, sender_name, chat_jid)
        VALUES ('delete', old.id, old.body, old.sender_jid, old.sender_name, old.chat_jid);
        INSERT INTO messages_fts(rowid, body, sender_jid, sender_name, chat_jid)
        VALUES (new.id, new.body, new.sender_jid, new.sender_name, new.chat_jid);
      END
    `);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "fts unavailable";
    console.log(JSON.stringify({ event: "fts_unavailable", message }));
    return false;
  }
}
