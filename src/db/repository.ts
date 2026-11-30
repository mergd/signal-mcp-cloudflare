import type { ContactRecord, GroupRecord } from "../signal/directory";
import type { ReadEffect, StoredMessage } from "../signal/envelopes";

export async function insertMessages(db: D1Database, messages: StoredMessage[], now: number): Promise<number> {
  let inserted = 0;
  for (const message of messages) {
    const result = await db
      .prepare(
        `INSERT OR IGNORE INTO messages (
          id, conversation_id, conversation_type, sender, sender_name, body, timestamp,
          direction, read, kind, quote_json, attachments_json, inserted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        message.id,
        message.conversationId,
        message.conversationType,
        message.sender,
        message.senderName,
        message.body,
        message.timestamp,
        message.direction,
        message.read ? 1 : 0,
        message.kind,
        message.quoteJson,
        message.attachmentsJson,
        now,
      )
      .run();
    if ((result.meta.changes ?? 0) > 0) {
      inserted += 1;
      await db
        .prepare("INSERT INTO messages_fts (message_id, body, sender_name) VALUES (?, ?, ?)")
        .bind(message.id, message.body ?? "", message.senderName ?? "")
        .run();
      await upsertChat(db, message);
    }
  }
  return inserted;
}

export async function applyReads(db: D1Database, reads: ReadEffect[]): Promise<void> {
  const conversations = new Set<string>();
  for (const read of reads) {
    const rows = await db
      .prepare(
        "SELECT conversation_id FROM messages WHERE sender = ? AND timestamp = ? AND direction = 'in'",
      )
      .bind(read.sender, read.timestamp)
      .all<{ conversation_id: string }>();
    await db
      .prepare("UPDATE messages SET read = 1 WHERE sender = ? AND timestamp = ? AND direction = 'in'")
      .bind(read.sender, read.timestamp)
      .run();
    for (const row of rows.results) conversations.add(row.conversation_id);
  }
  for (const conversationId of conversations) await recountUnread(db, conversationId);
}

export async function replaceDirectory(
  db: D1Database,
  contacts: ContactRecord[],
  groups: GroupRecord[],
  now: number,
): Promise<void> {
  for (const contact of contacts) {
    await db
      .prepare(
        `INSERT INTO contacts (id, number, name, profile_name, username, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           number = excluded.number,
           name = excluded.name,
           profile_name = excluded.profile_name,
           username = excluded.username,
           updated_at = excluded.updated_at`,
      )
      .bind(contact.id, contact.number, contact.name, contact.profileName, contact.username, now)
      .run();
    const title = contact.name ?? contact.profileName ?? contact.username ?? contact.number;
    if (title) {
      await db
        .prepare(
          `INSERT INTO chats (id, type, title, last_message_at, last_preview, unread_count)
           VALUES (?, 'dm', ?, NULL, NULL, 0)
           ON CONFLICT(id) DO UPDATE SET title = excluded.title`,
        )
        .bind(`dm:${contact.id}`, title)
        .run();
    }
  }
  for (const group of groups) {
    await db
      .prepare(
        `INSERT INTO groups (id, name, description, members_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           members_json = excluded.members_json,
           updated_at = excluded.updated_at`,
      )
      .bind(group.id, group.name, group.description, group.membersJson, now)
      .run();
    if (group.name) {
      await db
        .prepare(
          `INSERT INTO chats (id, type, title, last_message_at, last_preview, unread_count)
           VALUES (?, 'group', ?, NULL, NULL, 0)
           ON CONFLICT(id) DO UPDATE SET title = excluded.title`,
        )
        .bind(`group:${group.id}`, group.name)
        .run();
    }
  }
}

export async function listChats(db: D1Database, limit: number): Promise<Record<string, unknown>[]> {
  const rows = await db
    .prepare(
      `SELECT id, type, title, last_message_at, last_preview, unread_count
       FROM chats ORDER BY COALESCE(last_message_at, 0) DESC LIMIT ?`,
    )
    .bind(limit)
    .all();
  return rows.results;
}

export async function readMessages(
  db: D1Database,
  conversationId: string,
  limit: number,
  before: number | null,
): Promise<StoredMessage[]> {
  const rows = await db
    .prepare(
      `SELECT id, conversation_id, conversation_type, sender, sender_name, body, timestamp,
              direction, read, kind, quote_json, attachments_json
       FROM messages
       WHERE conversation_id = ? AND (? IS NULL OR timestamp < ?)
       ORDER BY timestamp DESC LIMIT ?`,
    )
    .bind(conversationId, before, before, limit)
    .all<MessageRow>();
  return rows.results.map(rowToMessage);
}

export async function searchMessages(db: D1Database, match: string, limit: number): Promise<StoredMessage[]> {
  const rows = await db
    .prepare(
      `SELECT m.id, m.conversation_id, m.conversation_type, m.sender, m.sender_name, m.body,
              m.timestamp, m.direction, m.read, m.kind, m.quote_json, m.attachments_json
       FROM messages_fts
       JOIN messages m ON m.id = messages_fts.message_id
       WHERE messages_fts MATCH ?
       ORDER BY m.timestamp DESC
       LIMIT ?`,
    )
    .bind(match, limit)
    .all<MessageRow>();
  return rows.results.map(rowToMessage);
}

export async function listContacts(db: D1Database, limit: number): Promise<Record<string, unknown>[]> {
  const rows = await db
    .prepare(
      "SELECT id, number, name, profile_name, username, updated_at FROM contacts ORDER BY COALESCE(name, profile_name, id) LIMIT ?",
    )
    .bind(limit)
    .all();
  return rows.results;
}

export async function listGroups(db: D1Database, limit: number): Promise<Record<string, unknown>[]> {
  const rows = await db
    .prepare("SELECT id, name, description, members_json, updated_at FROM groups ORDER BY COALESCE(name, id) LIMIT ?")
    .bind(limit)
    .all();
  return rows.results.map((row) => ({
    ...row,
    members: parseMembers(row.members_json),
    members_json: undefined,
  }));
}

export async function receiptTargets(
  db: D1Database,
  conversationId: string,
  timestamp: number | null,
): Promise<Array<{ sender: string; timestamp: number }>> {
  const rows = timestamp
    ? await db
        .prepare(
          `SELECT sender, timestamp FROM messages
           WHERE conversation_id = ? AND direction = 'in' AND timestamp = ? AND sender IS NOT NULL
           LIMIT 1`,
        )
        .bind(conversationId, timestamp)
        .all<{ sender: string; timestamp: number }>()
    : await db
        .prepare(
          `SELECT sender, timestamp FROM messages
           WHERE conversation_id = ? AND direction = 'in' AND read = 0 AND sender IS NOT NULL
           ORDER BY timestamp DESC LIMIT 20`,
        )
        .bind(conversationId)
        .all<{ sender: string; timestamp: number }>();
  return rows.results;
}

export async function markConversationRead(
  db: D1Database,
  conversationId: string,
  timestamp: number | null,
): Promise<void> {
  if (timestamp) {
    await db
      .prepare("UPDATE messages SET read = 1 WHERE conversation_id = ? AND timestamp = ? AND direction = 'in'")
      .bind(conversationId, timestamp)
      .run();
  } else {
    await db
      .prepare("UPDATE messages SET read = 1 WHERE conversation_id = ? AND direction = 'in'")
      .bind(conversationId)
      .run();
  }
  await recountUnread(db, conversationId);
}

async function upsertChat(db: D1Database, message: StoredMessage): Promise<void> {
  const preview = (message.body ?? "").slice(0, 140);
  const title = message.senderName;
  await db
    .prepare(
      `INSERT INTO chats (id, type, title, last_message_at, last_preview, unread_count)
       VALUES (?, ?, ?, ?, ?, 0)
       ON CONFLICT(id) DO UPDATE SET
         last_message_at = CASE
           WHEN chats.last_message_at IS NULL OR excluded.last_message_at > chats.last_message_at THEN excluded.last_message_at
           ELSE chats.last_message_at
         END,
         last_preview = CASE
           WHEN chats.last_message_at IS NULL OR excluded.last_message_at >= chats.last_message_at THEN excluded.last_preview
           ELSE chats.last_preview
         END,
         title = COALESCE(chats.title, excluded.title)`,
    )
    .bind(message.conversationId, message.conversationType, title, message.timestamp, preview)
    .run();
  await recountUnread(db, message.conversationId);
}

async function recountUnread(db: D1Database, conversationId: string): Promise<void> {
  await db
    .prepare(
      `UPDATE chats SET unread_count = (
        SELECT COUNT(*) FROM messages WHERE conversation_id = ? AND direction = 'in' AND read = 0
      ) WHERE id = ?`,
    )
    .bind(conversationId, conversationId)
    .run();
}

interface MessageRow {
  id: string;
  conversation_id: string;
  conversation_type: string;
  sender: string | null;
  sender_name: string | null;
  body: string | null;
  timestamp: number;
  direction: string;
  read: number;
  kind: string;
  quote_json: string | null;
  attachments_json: string | null;
}

function rowToMessage(row: MessageRow): StoredMessage {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    conversationType: row.conversation_type === "group" ? "group" : "dm",
    sender: row.sender,
    senderName: row.sender_name,
    body: row.body,
    timestamp: row.timestamp,
    direction: row.direction === "out" ? "out" : "in",
    read: row.read === 1,
    kind: row.kind,
    quoteJson: row.quote_json,
    attachmentsJson: row.attachments_json,
  };
}

function parseMembers(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
