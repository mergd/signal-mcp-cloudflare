import type { Contact, WAMessage } from "@whiskeysockets/baileys";
import { MESSAGE_RETURN_CHARS, PREVIEW_CHARS, SEND_LIMIT, SEND_WINDOW_MS } from "./config";
import { WhatsAppFailure } from "../errors";
import { chatKind, phoneOf, usableJid } from "./jid";
import { chatStamp, summarize, type StoredMessage } from "./normalize";
import { changes, queryRows, type SqlBinding } from "./sql";
import { nowMs } from "../time";
import type { ChatView, ContactView, MessageView } from "./types";

interface MetaRow {
  linked: number;
  account_jid: string | null;
  account_name: string | null;
  last_receive_at: number | null;
  last_error: string | null;
  send_window_start: number | null;
  send_count: number;
}

export interface Meta {
  linked: boolean;
  accountJid: string | null;
  accountName: string | null;
  lastReceiveAt: number | null;
  lastError: string | null;
  sendWindowStart: number | null;
  sendCount: number;
}

interface MessageRow {
  id: number;
  chat_jid: string;
  wa_id: string;
  sender_jid: string | null;
  sender_name: string | null;
  timestamp: number;
  direction: string;
  body: string | null;
  kind: string;
  quoted_id: string | null;
  from_me: number;
  participant: string | null;
  expires_at: number | null;
}

export interface QuoteTarget {
  body: string | null;
  fromMe: boolean;
  participant: string | null;
}

export class MessageStore {
  historyTruncated = false;
  private historyCount = 0;

  constructor(
    private readonly sql: SqlStorage,
    private readonly batch: <T>(run: () => T) => T,
    private readonly fts: boolean,
    private readonly historyCap: number,
    private readonly historyDays: number,
  ) {}

  meta(): Meta {
    const row = queryRows<MetaRow>(
      this.sql,
      "SELECT linked, account_jid, account_name, last_receive_at, last_error, send_window_start, send_count FROM meta WHERE id = 1",
    )[0];
    if (!row) {
      return {
        linked: false,
        accountJid: null,
        accountName: null,
        lastReceiveAt: null,
        lastError: null,
        sendWindowStart: null,
        sendCount: 0,
      };
    }
    return {
      linked: row.linked === 1,
      accountJid: row.account_jid,
      accountName: row.account_name,
      lastReceiveAt: row.last_receive_at,
      lastError: row.last_error,
      sendWindowStart: row.send_window_start,
      sendCount: row.send_count,
    };
  }

  markLinked(jid: string | null, name: string | null): void {
    const current = this.meta();
    if (current.linked && current.accountJid === jid && (name === null || current.accountName === name)) return;
    this.sql.exec(
      "UPDATE meta SET linked = 1, account_jid = COALESCE(?, account_jid), account_name = COALESCE(?, account_name), last_error = NULL WHERE id = 1",
      jid,
      name,
    );
  }

  markUnlinked(error: string | null): void {
    this.sql.exec(
      "UPDATE meta SET linked = 0, account_jid = NULL, account_name = NULL, last_error = ? WHERE id = 1",
      error,
    );
  }

  setLastError(error: string | null): void {
    this.sql.exec("UPDATE meta SET last_error = ? WHERE id = 1", error);
  }

  setLastReceive(at: number): void {
    this.sql.exec("UPDATE meta SET last_receive_at = ?, last_error = NULL WHERE id = 1", at);
  }

  assertSend(now: number): void {
    const meta = this.meta();
    if (meta.sendWindowStart !== null && now - meta.sendWindowStart < SEND_WINDOW_MS && meta.sendCount >= SEND_LIMIT) {
      throw new WhatsAppFailure("Send rate limit reached: 20 messages per 10 minutes.");
    }
  }

  recordSend(now: number): void {
    const meta = this.meta();
    const fresh = meta.sendWindowStart === null || now - meta.sendWindowStart >= SEND_WINDOW_MS;
    this.sql.exec(
      "UPDATE meta SET send_window_start = ?, send_count = ? WHERE id = 1",
      fresh ? now : meta.sendWindowStart,
      fresh ? 1 : meta.sendCount + 1,
    );
  }

  resetHistoryCursor(): void {
    this.historyCount = 0;
    this.historyTruncated = false;
  }

  canTakeHistory(): boolean {
    if (this.historyTruncated || this.historyCount >= this.historyCap) return false;
    const row = queryRows<{ n: number }>(this.sql, "SELECT COUNT(*) AS n FROM messages")[0];
    return (row?.n ?? 0) < this.historyCap;
  }

  ingestMessages(messages: WAMessage[], history: boolean): number {
    const cutoff = Math.floor(nowMs() / 1000) - this.historyDays * 86_400;
    let added = 0;
    this.batch(() => {
      for (const message of messages) {
        const stored = summarize(message);
        if (!stored) continue;
        if (stored.redactId) {
          this.redact(stored.chatJid, stored.redactId);
          continue;
        }
        if (history && stored.timestamp < cutoff) continue;
        if (history && this.historyCount >= this.historyCap) {
          this.historyTruncated = true;
          break;
        }
        if (this.insertMessage(stored, history)) {
          added += 1;
          if (history) this.historyCount += 1;
        }
      }
    });
    if (added > 0) this.prune();
    return added;
  }

  ingestChats(chats: readonly ChatLike[]): void {
    this.batch(() => {
      for (const chat of chats) this.upsertChat(chat);
    });
  }

  ingestContacts(contacts: Contact[]): void {
    this.batch(() => {
      for (const contact of contacts) this.upsertContact(contact);
    });
  }

  redact(chatJid: string, waId: string): void {
    this.sql.exec(
      "UPDATE messages SET body = NULL, kind = 'revoked' WHERE chat_jid = ? AND wa_id = ?",
      chatJid,
      waId,
    );
  }

  messageBody(chatJid: string, waId: string): string | null {
    const row = queryRows<{ body: string | null }>(
      this.sql,
      "SELECT body FROM messages WHERE chat_jid = ? AND wa_id = ? ORDER BY id DESC LIMIT 1",
      chatJid,
      waId,
    )[0];
    return row?.body ?? null;
  }

  quoteTarget(chatJid: string, waId: string): QuoteTarget | null {
    const row = queryRows<Pick<MessageRow, "body" | "from_me" | "participant">>(
      this.sql,
      "SELECT body, from_me, participant FROM messages WHERE chat_jid = ? AND wa_id = ? ORDER BY id DESC LIMIT 1",
      chatJid,
      waId,
    )[0];
    if (!row) return null;
    return { body: row.body, fromMe: row.from_me === 1, participant: row.participant };
  }

  recentIncoming(chatJid: string, limit: number): { id: string; participant: string | null }[] {
    return queryRows<{ wa_id: string; participant: string | null }>(
      this.sql,
      "SELECT wa_id, participant FROM messages WHERE chat_jid = ? AND from_me = 0 ORDER BY timestamp DESC, id DESC LIMIT ?",
      chatJid,
      limit,
    ).map((row) => ({ id: row.wa_id, participant: row.participant }));
  }

  markChatRead(chatJid: string): void {
    this.sql.exec("UPDATE chats SET unread = 0 WHERE jid = ?", chatJid);
  }

  listChats(query: string | null, limit: number): { chats: ChatView[] } {
    this.clearExpired();
    const pattern = query ? likePattern(query) : "";
    const rows = queryRows<{
      jid: string;
      kind: string;
      title: string;
      last_timestamp: number;
      unread: number;
      archived: number;
      body: string | null;
      direction: string | null;
    }>(
      this.sql,
      `SELECT
        c.jid AS jid,
        c.kind AS kind,
        COALESCE(c.name, ct.name, ct.notify, ct.verified_name, c.jid) AS title,
        c.last_timestamp AS last_timestamp,
        c.unread AS unread,
        c.archived AS archived,
        m.body AS body,
        m.direction AS direction
      FROM chats c
      LEFT JOIN contacts ct ON ct.jid = c.jid
      LEFT JOIN messages m ON m.id = (
        SELECT id FROM messages WHERE chat_jid = c.jid ORDER BY timestamp DESC, id DESC LIMIT 1
      )
      WHERE (? = '' OR c.jid LIKE ? ESCAPE '\\' OR COALESCE(c.name, ct.name, ct.notify, ct.verified_name, '') LIKE ? ESCAPE '\\')
      ORDER BY c.last_timestamp DESC
      LIMIT ?`,
      pattern === "" ? "" : "x",
      pattern,
      pattern,
      limit,
    );
    return {
      chats: rows.map((row) => ({
        jid: row.jid,
        kind: row.kind === "group" ? "group" : "direct",
        title: row.title,
        lastTimestamp: row.last_timestamp,
        unread: row.unread,
        archived: row.archived === 1,
        preview: preview(row.body),
        lastDirection: row.direction === "in" || row.direction === "out" ? row.direction : null,
      })),
    };
  }

  getChat(
    chatJid: string,
    limit: number,
    beforeTimestamp: number | null,
    beforeId: number | null,
    query: string | null,
  ): { jid: string; messages: MessageView[] } {
    this.clearExpired();
    const pattern = query ? likePattern(query) : "";
    const rows = queryRows<MessageRow>(
      this.sql,
      `SELECT id, chat_jid, wa_id, sender_jid, sender_name, timestamp, direction, body, kind, quoted_id, from_me, participant, expires_at
      FROM messages
      WHERE chat_jid = ?
        AND (? = '' OR COALESCE(body, '') LIKE ? ESCAPE '\\')
        AND (
          ? IS NULL
          OR timestamp < ?
          OR (timestamp = ? AND (? IS NULL OR id < ?))
        )
      ORDER BY timestamp DESC, id DESC
      LIMIT ?`,
      chatJid,
      pattern === "" ? "" : "x",
      pattern,
      beforeTimestamp,
      beforeTimestamp,
      beforeTimestamp,
      beforeId,
      beforeId,
      limit,
    );
    return { jid: chatJid, messages: rows.map((row) => toView(row)) };
  }

  searchMessages(query: string, limit: number, chatJid: string | null): { messages: MessageView[] } {
    this.clearExpired();
    if (this.fts) {
      try {
        return { messages: this.searchFts(query, limit, chatJid) };
      } catch (error) {
        const message = error instanceof Error ? error.message : "fts query failed";
        console.log(JSON.stringify({ event: "fts_query_failed", message }));
      }
    }
    const pattern = likePattern(query);
    const rows = queryRows<MessageRow>(
      this.sql,
      `SELECT id, chat_jid, wa_id, sender_jid, sender_name, timestamp, direction, body, kind, quoted_id, from_me, participant, expires_at
      FROM messages
      WHERE COALESCE(body, '') LIKE ? ESCAPE '\\'
        AND (? IS NULL OR chat_jid = ?)
      ORDER BY timestamp DESC, id DESC
      LIMIT ?`,
      pattern,
      chatJid,
      chatJid,
      limit,
    );
    return { messages: rows.map((row) => toView(row)) };
  }

  listContacts(query: string | null, limit: number): { contacts: ContactView[] } {
    const pattern = query ? likePattern(query) : "";
    const rows = queryRows<{
      jid: string;
      phone: string | null;
      name: string | null;
      notify: string | null;
      verified_name: string | null;
    }>(
      this.sql,
      `SELECT jid, phone, name, notify, verified_name
      FROM contacts
      WHERE (? = '' OR jid LIKE ? ESCAPE '\\' OR COALESCE(name, '') LIKE ? ESCAPE '\\' OR COALESCE(notify, '') LIKE ? ESCAPE '\\' OR COALESCE(phone, '') LIKE ? ESCAPE '\\')
      ORDER BY COALESCE(name, notify, phone, jid)
      LIMIT ?`,
      pattern === "" ? "" : "x",
      pattern,
      pattern,
      pattern,
      pattern,
      limit,
    );
    return {
      contacts: rows.map((row) => ({
        jid: row.jid,
        phone: row.phone,
        name: row.name,
        notify: row.notify,
        verifiedName: row.verified_name,
      })),
    };
  }

  private searchFts(query: string, limit: number, chatJid: string | null): MessageView[] {
    const rows = queryRows<MessageRow>(
      this.sql,
      `SELECT m.id, m.chat_jid, m.wa_id, m.sender_jid, m.sender_name, m.timestamp, m.direction, m.body, m.kind, m.quoted_id, m.from_me, m.participant, m.expires_at
      FROM messages m
      JOIN messages_fts ON messages_fts.rowid = m.id
      WHERE messages_fts MATCH ?
        AND (? IS NULL OR m.chat_jid = ?)
      ORDER BY m.timestamp DESC, m.id DESC
      LIMIT ?`,
      toFtsQuery(query),
      chatJid,
      chatJid,
      limit,
    );
    return rows.map((row) => toView(row));
  }

  private insertMessage(stored: StoredMessage, history: boolean): boolean {
    const now = nowMs();
    const dedupe = `${stored.chatJid}|${stored.waId}|${stored.fromMe ? 1 : 0}`;
    const bindings: SqlBinding[] = [
      dedupe,
      stored.chatJid,
      stored.waId,
      stored.senderJid,
      stored.senderName,
      stored.timestamp,
      stored.direction,
      stored.body,
      stored.kind,
      stored.quotedId,
      stored.fromMe ? 1 : 0,
      stored.participant,
      stored.expiresAt,
      now,
    ];
    this.sql.exec(
      `INSERT OR IGNORE INTO messages (
        dedupe_key, chat_jid, wa_id, sender_jid, sender_name, timestamp, direction, body, kind, quoted_id, from_me, participant, expires_at, ingested_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...bindings,
    );
    const wrote = changes(this.sql) > 0;
    if (!wrote && !history) {
      this.sql.exec(
        `UPDATE messages SET
          body = COALESCE(?, body),
          kind = ?,
          sender_name = COALESCE(?, sender_name),
          quoted_id = COALESCE(?, quoted_id),
          expires_at = COALESCE(?, expires_at)
        WHERE dedupe_key = ?`,
        stored.body,
        stored.kind,
        stored.senderName,
        stored.quotedId,
        stored.expiresAt,
        dedupe,
      );
    }
    if (!wrote) return false;
    const unread = stored.direction === "in" ? 1 : 0;
    this.sql.exec(
      `INSERT INTO chats (jid, name, kind, unread, last_timestamp, archived)
      VALUES (?, NULL, ?, ?, ?, 0)
      ON CONFLICT(jid) DO UPDATE SET
        last_timestamp = MAX(chats.last_timestamp, excluded.last_timestamp),
        unread = chats.unread + excluded.unread`,
      stored.chatJid,
      chatKind(stored.chatJid),
      unread,
      stored.timestamp,
    );
    if (stored.senderName && stored.senderJid) {
      this.sql.exec(
        `INSERT INTO contacts (jid, phone, name, notify, verified_name, updated_at)
        VALUES (?, ?, NULL, ?, NULL, ?)
        ON CONFLICT(jid) DO UPDATE SET
          notify = COALESCE(contacts.notify, excluded.notify),
          phone = COALESCE(contacts.phone, excluded.phone),
          updated_at = excluded.updated_at`,
        stored.senderJid,
        phoneOf(stored.senderJid),
        stored.senderName,
        now,
      );
    }
    return true;
  }

  private upsertChat(chat: ChatLike): void {
    const jid = usableJid(chat.id);
    if (!jid) return;
    const name = typeof chat.name === "string" && chat.name.trim() ? chat.name.trim().slice(0, 200) : null;
    const unread = asNonNegative(chat.unreadCount);
    const stamp = Math.max(chatStamp(chat.conversationTimestamp), chatStamp(chat.lastMessageRecvTimestamp));
    const archived = chat.archived ? 1 : 0;
    this.sql.exec(
      `INSERT INTO chats (jid, name, kind, unread, last_timestamp, archived)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = COALESCE(excluded.name, chats.name),
        kind = excluded.kind,
        unread = excluded.unread,
        last_timestamp = MAX(chats.last_timestamp, excluded.last_timestamp),
        archived = excluded.archived`,
      jid,
      name,
      chatKind(jid),
      unread,
      stamp,
      archived,
    );
  }

  private upsertContact(contact: Contact): void {
    const jid = usableJid(contact.id) ?? usableJid(contact.jid);
    if (!jid) return;
    const name = clean(contact.name);
    const notify = clean(contact.notify);
    const verified = clean(contact.verifiedName);
    this.sql.exec(
      `INSERT INTO contacts (jid, phone, name, notify, verified_name, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        phone = COALESCE(excluded.phone, contacts.phone),
        name = COALESCE(excluded.name, contacts.name),
        notify = COALESCE(excluded.notify, contacts.notify),
        verified_name = COALESCE(excluded.verified_name, contacts.verified_name),
        updated_at = excluded.updated_at`,
      jid,
      phoneOf(jid),
      name,
      notify,
      verified,
      nowMs(),
    );
  }

  private prune(): void {
    const row = queryRows<{ n: number }>(this.sql, "SELECT COUNT(*) AS n FROM messages")[0];
    const count = row?.n ?? 0;
    if (count <= this.historyCap) return;
    this.sql.exec(
      "DELETE FROM messages WHERE id IN (SELECT id FROM messages ORDER BY timestamp ASC, id ASC LIMIT ?)",
      count - this.historyCap,
    );
  }

  private clearExpired(): void {
    this.sql.exec(
      "UPDATE messages SET body = NULL WHERE expires_at IS NOT NULL AND expires_at <= ? AND body IS NOT NULL",
      Math.floor(nowMs() / 1000),
    );
  }
}

function toView(row: MessageRow): MessageView {
  const body = row.body ?? null;
  const truncated = body !== null && body.length > MESSAGE_RETURN_CHARS;
  return {
    id: row.id,
    chatJid: row.chat_jid,
    waId: row.wa_id,
    timestamp: row.timestamp,
    direction: row.direction === "out" ? "out" : "in",
    senderJid: row.sender_jid,
    senderName: row.sender_name,
    body: truncated && body ? body.slice(0, MESSAGE_RETURN_CHARS) : body,
    truncated,
    kind: row.kind,
    quotedId: row.quoted_id,
    expiresAt: row.expires_at,
  };
}

function preview(body: string | null): string | null {
  if (!body) return null;
  const flat = body.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS)}…` : flat;
}

function likePattern(query: string): string {
  const escaped = query.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
  return `%${escaped}%`;
}

function toFtsQuery(query: string): string {
  return `"${query.replaceAll('"', " ").trim()}"`;
}

function clean(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 200) : null;
}

interface ChatLike {
  id?: string | null;
  name?: string | null;
  unreadCount?: unknown;
  conversationTimestamp?: unknown;
  lastMessageRecvTimestamp?: number;
  archived?: boolean | null;
}

function asNonNegative(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.trunc(value);
  return 0;
}
