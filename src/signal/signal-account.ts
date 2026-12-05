import { DurableObject } from "cloudflare:workers";
import { readBounded, sha256Hex } from "../bytes";
import { decryptState, encryptState, importStateKey } from "./cipher";
import {
  ALARM_DELAY_MS,
  containerIdleMs,
  deviceName,
  LINK_IDLE_MS,
  receiveIntervalMs,
  MAX_STATE_BYTES,
  MESSAGE_RETURN_CHARS,
  PREVIEW_CHARS,
  SEND_LIMIT,
  SEND_WINDOW_MS,
  shouldReceive,
} from "./config";
import { getContainer } from "./container";
import { ContainerClient } from "./container-api";
import type { ContainerHealth } from "./container-api";
import { contactsFromRpc, groupsFromRpc, type ContactRow, type GroupRow } from "./directory";
import { safeError, SignalFailure } from "../errors";
import { groupReceipts, interpretEnvelope, likePattern, toFtsQuery, type IncomingMessage } from "./normalize";
import { CHATS_SQL, migrate } from "./schema";
import type {
  ChatView,
  ContactView,
  GroupView,
  LinkPhase,
  LinkStatus,
  MarkReadResult,
  MessageView,
  ReceiveOptions,
  ReceiveResult,
  ResetResult,
  SendResult,
} from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Meta {
  generation: number;
  contentSha256: string | null;
  pendingEpoch: number;
  committedEpoch: number;
  account: string | null;
  accountAci: string | null;
  accountNumber: string | null;
  deviceName: string | null;
  linkedAt: number | null;
  lastReceiveAt: number | null;
  lastSnapshotAt: number | null;
  stateWarning: string | null;
  lastError: string | null;
  bootId: string | null;
  linkPending: boolean;
  sendWindowStart: number | null;
  sendCount: number;
}

interface MetaRow {
  generation: number;
  content_sha256: string | null;
  pending_epoch: number;
  committed_epoch: number;
  account: string | null;
  account_aci: string | null;
  account_number: string | null;
  device_name: string | null;
  linked_at: number | null;
  last_receive_at: number | null;
  last_snapshot_at: number | null;
  state_warning: string | null;
  last_error: string | null;
  boot_id: string | null;
  link_pending: number;
  send_window_start: number | null;
  send_count: number;
}

interface MessageRow {
  id: number;
  conversation_id: string;
  timestamp: number;
  direction: string;
  sender: string | null;
  sender_name: string | null;
  body: string | null;
  attachment_count: number;
  view_once: number;
  deleted: number;
  expires_at: number | null;
}

interface ChatRow {
  conversation_id: string;
  kind: string;
  peer: string;
  last_timestamp: number;
  unread: number;
  title: string;
  id: number | null;
  body: string | null;
  direction: string | null;
  deleted: number;
  view_once: number;
  attachment_count: number;
  expires_at: number | null;
}

export class SignalAccount extends DurableObject<Env> {
  #fts = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.#fts = migrate(ctx.storage.sql);
      const container = getContainer(ctx);
      if (!container?.running) return;
      const idle = this.#readMeta().linkPending ? LINK_IDLE_MS : containerIdleMs(env);
      await container.setInactivityTimeout(idle);
    });
  }

  async alarm(): Promise<void> {
    const container = getContainer(this.ctx);
    const meta = this.#readMeta();
    if (!container?.running) {
      if (meta.pendingEpoch !== meta.committedEpoch) this.#noteLost();
      else if (meta.linkPending) {
        this.#setLinkPending(false);
        this.#setLastError("Linking was interrupted. Start again. If Signal shows an extra linked device, remove it.");
      }
      return;
    }
    if (meta.linkPending) {
      try {
        const live = await this.#client().link();
        if (live.link_phase === "linked") {
          await this.#captureLink(live);
          return;
        }
        if (live.link_phase === "error" || live.link_phase === "idle") {
          this.#setLinkPending(false);
          this.#noteLost();
          this.#setLastError(live.link_error ?? "Linking ended before it was saved.");
          return;
        }
        await this.#setIdle(LINK_IDLE_MS);
        await this.ctx.storage.setAlarm(Date.now() + ALARM_DELAY_MS);
      } catch (error) {
        this.#setLastError(safeError(error));
        console.log(JSON.stringify({ event: "link_alarm_failed", message: safeError(error) }));
        await this.ctx.storage.setAlarm(Date.now() + 30_000);
      }
      return;
    }
    try {
      if (meta.pendingEpoch !== meta.committedEpoch) await this.#persist();
      const health = await this.#client().health();
      if (health.daemon !== "running") await this.#client().startDaemon();
    } catch (error) {
      this.#setLastError(safeError(error));
      console.log(JSON.stringify({ event: "snapshot_retry_failed", message: safeError(error) }));
      await this.ctx.storage.setAlarm(Date.now() + 30_000);
    }
  }

  async linkStatus(): Promise<LinkStatus> {
    let phase: LinkPhase = "idle";
    let uri: string | null = null;
    const container = getContainer(this.ctx);
    const before = this.#readMeta();
    if (!container?.running && before.linkPending) {
      this.#noteLost();
      this.#setLastError("Linking was interrupted. Start again. If Signal shows an extra linked device, remove it.");
    } else if (container?.running) {
      const live = await this.#client().link();
      phase = live.link_phase;
      uri = live.link_phase === "pending" ? live.device_link_uri : null;
      if (live.link_phase === "linked" && !this.#readMeta().account) {
        await this.#captureLink(live);
        phase = "linked";
        uri = null;
      } else if (live.link_phase === "error") {
        this.#setLinkPending(false);
        this.#noteLost();
        this.#setLastError(live.link_error ?? "Linking failed. Start again.");
        phase = "error";
        uri = null;
      }
    }
    const meta = this.#readMeta();
    return this.#status(meta.account ? "linked" : phase, meta.account ? null : uri);
  }

  async linkStart(): Promise<LinkStatus> {
    const meta = this.#readMeta();
    if (meta.account) throw new SignalFailure("This server is already linked. Reset the device before linking again.");
    if (meta.stateWarning) throw new SignalFailure(warningMessage(meta.stateWarning));
    await this.#ensureReady(LINK_IDLE_MS);
    this.#setLinkPending(true);
    this.#bump();
    await this.ctx.storage.setAlarm(Date.now() + ALARM_DELAY_MS);
    try {
      const uri = await this.#client().linkStart(deviceName(this.env));
      return this.#status("pending", uri);
    } catch (error) {
      this.#setLinkPending(false);
      this.#noteLost();
      this.#setLastError(safeError(error));
      throw new SignalFailure(safeError(error));
    }
  }

  async receiveIfDue(now: number): Promise<ReceiveResult> {
    try {
      const meta = this.#readMeta();
      if (!meta.account) return skipped(meta, "not_linked");
      if (meta.linkPending) return skipped(meta, "link_in_progress");
      if (meta.stateWarning) return skipped(meta, "state_warning");
      if (!shouldReceive(meta.lastReceiveAt, now, receiveIntervalMs(this.env))) {
        return skipped(meta, "interval");
      }
      return await this.receiveNow();
    } catch (error) {
      this.#setLastError(safeError(error));
      console.log(JSON.stringify({ event: "receive_failed", message: safeError(error) }));
      return skipped(this.#readMeta(), "error");
    }
  }

  async receiveNow(): Promise<ReceiveResult> {
    return this.#sync();
  }

  async listChats(query: string | null, limit: number): Promise<{ chats: ChatView[] }> {
    const now = Date.now();
    this.#purgeExpired(now);
    const text = cleanQuery(query);
    const pattern = text ? likePattern(text) : "%";
    const rows = queryRows<ChatRow>(
      this.ctx.storage.sql,
      CHATS_SQL,
      text ?? "",
      pattern,
      pattern,
      pattern,
      clampLimit(limit, 30, 100),
    );
    return {
      chats: rows.map((row) => ({
        conversationId: row.conversation_id,
        kind: asKind(row.kind),
        title: row.title,
        peer: row.peer,
        lastTimestamp: row.last_timestamp,
        unread: row.unread,
        preview: row.direction ? clip(presentBody(row, now).body, PREVIEW_CHARS).text : null,
        lastDirection: row.direction ? asDirection(row.direction) : null,
      })),
    };
  }

  async readMessages(
    conversationId: string,
    limit: number,
    beforeTimestamp: number | null,
  ): Promise<{ messages: MessageView[]; hasMore: boolean }> {
    assertConversationId(conversationId);
    const now = Date.now();
    this.#purgeExpired(now);
    const capped = clampLimit(limit, 30, 100);
    const before = typeof beforeTimestamp === "number" && Number.isFinite(beforeTimestamp) ? beforeTimestamp : null;
    const rows = queryRows<MessageRow>(
      this.ctx.storage.sql,
      `SELECT id, conversation_id, timestamp, direction, sender, sender_name, body, attachment_count, view_once, deleted, expires_at
       FROM messages
       WHERE conversation_id = ? AND (? IS NULL OR timestamp < ?)
       ORDER BY timestamp DESC, id DESC
       LIMIT ?`,
      conversationId,
      before,
      before,
      capped,
    );
    return {
      hasMore: rows.length === capped,
      messages: rows.reverse().map((row) => presentMessage(row, now)),
    };
  }

  async searchMessages(query: string, limit: number): Promise<{ messages: MessageView[] }> {
    const text = cleanQuery(query);
    if (!text) throw new SignalFailure("Search needs at least one letter or number.");
    const now = Date.now();
    this.#purgeExpired(now);
    const capped = clampLimit(limit, 20, 50);
    const rows = this.#fts ? this.#searchFts(text, capped) : this.#searchLike(text, capped);
    return { messages: rows.map((row) => presentMessage(row, now)) };
  }

  async listContacts(query: string | null, refresh: boolean): Promise<{ contacts: ContactView[] }> {
    if (refresh) {
      await this.#withMutation(async (client) => {
        const result = await client.rpc("listContacts", { account: this.#requireAccount(), allRecipients: true });
        this.#replaceContacts(contactsFromRpc(result));
      });
    }
    return { contacts: this.#queryContacts(cleanQuery(query)) };
  }

  async listGroups(query: string | null, refresh: boolean): Promise<{ groups: GroupView[] }> {
    if (refresh) {
      await this.#withMutation(async (client) => {
        const result = await client.rpc("listGroups", { account: this.#requireAccount() });
        this.#replaceGroups(groupsFromRpc(result));
      });
    }
    return { groups: this.#queryGroups(cleanQuery(query)) };
  }

  async sendMessage(message: string, recipient: string | null, groupId: string | null): Promise<SendResult> {
    const text = message.trim();
    if (text.length < 1 || text.length > 4000) throw new SignalFailure("Message must be 1 to 4000 characters.");
    if (Boolean(recipient) === Boolean(groupId)) {
      throw new SignalFailure("Provide exactly one of recipient or group_id.");
    }
    if (recipient && (recipient.length > 200 || recipient.includes("\n"))) {
      throw new SignalFailure("Recipient is invalid.");
    }
    if (groupId && (groupId.length > 200 || groupId.includes("\n"))) {
      throw new SignalFailure("group_id is invalid.");
    }
    this.#assertRateLimit();
    let timestamp: number | null = null;
    await this.#withMutation(async (client) => {
      const result = await client.rpc("send", sendParams(this.#requireAccount(), text, recipient, groupId), 60);
      timestamp = timestampOf(result);
      this.#recordSend();
    });
    return { timestamp };
  }

  async markRead(conversationId: string): Promise<MarkReadResult> {
    assertConversationId(conversationId);
    const unread = queryRows<{ sender: string; timestamp: number }>(
      this.ctx.storage.sql,
      `SELECT sender, timestamp FROM messages
       WHERE conversation_id = ? AND direction = 'in' AND read_at IS NULL AND sender IS NOT NULL AND deleted = 0`,
      conversationId,
    );
    if (unread.length === 0) return { marked: 0 };
    await this.#withMutation(async (client) => {
      const account = this.#requireAccount();
      for (const batch of groupReceipts(unread)) {
        await client.rpc(
          "sendReceipt",
          { account, recipient: [batch.recipient], targetTimestamp: batch.timestamps, type: "read" },
          60,
        );
      }
      const now = Date.now();
      this.ctx.storage.sql.exec(
        "UPDATE messages SET read_at = ? WHERE conversation_id = ? AND direction = 'in' AND read_at IS NULL",
        now,
        conversationId,
      );
      this.ctx.storage.sql.exec("UPDATE conversations SET unread = 0 WHERE id = ?", conversationId);
    });
    return { marked: unread.length };
  }

  async acknowledgeStateWarning(): Promise<LinkStatus> {
    const meta = this.#readMeta();
    if (meta.stateWarning) {
      this.ctx.storage.sql.exec("UPDATE meta SET state_warning = NULL, last_error = NULL WHERE id = 1");
    }
    return this.#status(this.#readMeta().account ? "linked" : "idle", null);
  }

  async resetDevice(confirm: string): Promise<ResetResult> {
    if (confirm !== "DELETE-SIGNAL-DEVICE") {
      throw new SignalFailure("reset_device requires confirm to be DELETE-SIGNAL-DEVICE");
    }
    const meta = this.#readMeta();
    const container = getContainer(this.ctx);
    if (container?.running) await container.destroy("reset");
    if (meta.generation > 0) await this.env.SIGNAL_STATE.delete(`state/g/${meta.generation}.bin`);
    if (meta.generation > 1) await this.env.SIGNAL_STATE.delete(`state/g/${meta.generation - 1}.bin`);
    this.ctx.storage.sql.exec(
      `UPDATE meta SET
        generation = 0, content_sha256 = NULL, pending_epoch = 0, committed_epoch = 0,
        account = NULL, account_aci = NULL, account_number = NULL, device_name = NULL,
        linked_at = NULL, state_warning = NULL, last_error = NULL, boot_id = NULL,
        link_pending = 0, last_snapshot_at = NULL, send_window_start = NULL, send_count = 0
       WHERE id = 1`,
    );
    return { reset: true, messagesKept: true };
  }

  async #captureLink(live: ContainerHealth): Promise<void> {
    if (this.#readMeta().account) return;
    const account = live.account_number ?? live.account_aci;
    if (!account) throw new SignalFailure("Link finished without an account id.");
    this.ctx.storage.sql.exec(
      `UPDATE meta SET account = ?, account_number = ?, account_aci = ?, device_name = ?, linked_at = ?, link_pending = 0 WHERE id = 1`,
      account,
      live.account_number,
      live.account_aci,
      deviceName(this.env),
      Date.now(),
    );
    await this.#persistOrRetry();
    await this.#setIdle(containerIdleMs(this.env));
    await this.#sync({ minMs: 5_000, idleMs: 2_000, maxMs: 30_000 });
  }

  async #sync(options?: ReceiveOptions): Promise<ReceiveResult> {
    const meta = this.#readMeta();
    if (!meta.account) return skipped(meta, "not_linked");
    if (meta.stateWarning) throw new SignalFailure(warningMessage(meta.stateWarning));
    if (meta.linkPending) return skipped(meta, "link_in_progress");
    let ingested = 0;
    let through: number | null = null;
    await this.#withMutation(async (client) => {
      const drained = await client.drain(clampDrain(options));
      if (drained.overflow) console.log(JSON.stringify({ event: "receive_buffer_overflow" }));
      ingested = this.#ingest(drained.events.map((event) => event.payload));
      try {
        await this.#refreshDirectory(client);
      } catch (error) {
        console.log(JSON.stringify({ event: "directory_refresh_failed", message: safeError(error) }));
      }
      through = drained.throughSeq;
    });
    try {
      const client = this.#client();
      const health = await client.health();
      if (health.daemon !== "running") await client.startDaemon();
      if (through !== null) await client.ack(through);
    } catch (error) {
      console.log(JSON.stringify({ event: "drain_ack_failed", message: safeError(error) }));
    }
    this.#setLastReceive(Date.now());
    return { skipped: false, reason: null, ingested, linked: true, stateWarning: this.#readMeta().stateWarning };
  }

  async #withMutation<T>(fn: (client: ContainerClient) => Promise<T>): Promise<T> {
    const meta = this.#readMeta();
    if (meta.stateWarning) throw new SignalFailure(warningMessage(meta.stateWarning));
    if (!meta.account) throw new SignalFailure("Signal is not linked yet. Open /link or call link_start.");
    if (meta.linkPending) throw new SignalFailure("Linking is in progress.");
    await this.#ensureReady();
    this.#bump();
    await this.ctx.storage.setAlarm(Date.now() + ALARM_DELAY_MS);
    let value: T;
    try {
      value = await fn(this.#client());
    } catch (error) {
      await this.#persistBestEffort();
      throw error instanceof SignalFailure ? error : new SignalFailure(safeError(error));
    }
    await this.#persistOrRetry();
    return value;
  }

  async #ensureReady(idleMs?: number): Promise<void> {
    const container = this.#requireContainer();
    const idle = idleMs ?? containerIdleMs(this.env);
    let loaded = false;
    if (!container.running) {
      const meta = this.#readMeta();
      const dirty = meta.pendingEpoch !== meta.committedEpoch;
      container.start({ enableInternet: true, env: { DEVICE_NAME: deviceName(this.env) } });
      await container.setInactivityTimeout(idle);
      await this.#waitForSupervisor();
      if (dirty) this.#noteLost();
      await this.#loadState();
      loaded = true;
    } else if (idleMs !== undefined) {
      await container.setInactivityTimeout(idle);
    }
    const client = this.#client();
    const health = await client.health();
    const meta = this.#readMeta();
    if (!loaded && meta.bootId !== health.boot_id) {
      if (meta.pendingEpoch !== meta.committedEpoch) this.#noteLost();
      await this.#loadState();
    }
    const after = await client.health();
    if (after.daemon !== "running") await client.startDaemon();
    const ready = await client.health();
    this.#saveBoot(ready.boot_id);
    if (!this.#readMeta().linkPending) await this.#adoptContainerAccount();
  }

  async #loadState(): Promise<void> {
    const meta = this.#readMeta();
    const client = this.#client();
    if (meta.generation === 0) {
      await client.initEmpty();
      return;
    }
    if (!meta.contentSha256) throw new SignalFailure("State generation is set but the hash is missing. Refusing to restore.");
    const object = await this.env.SIGNAL_STATE.get(`state/g/${meta.generation}.bin`);
    if (!object) throw new SignalFailure(`Encrypted state generation ${meta.generation} is missing from storage.`);
    const encrypted = await readBounded(object.body, MAX_STATE_BYTES + 1024 * 1024);
    const plain = await decryptState(encrypted, await importStateKey(this.env.STATE_ENCRYPTION_KEY), meta.generation);
    const actual = await sha256Hex(plain);
    if (actual !== meta.contentSha256) {
      throw new SignalFailure("Encrypted state did not match the stored hash. Refusing to restore.");
    }
    const staged = await client.stage(plain);
    if (staged.sha256 !== actual) throw new SignalFailure("Container rejected the restored state hash.");
    await client.commit();
  }

  async #persist(): Promise<void> {
    const meta = this.#readMeta();
    if (meta.linkPending) throw new SignalFailure("Cannot snapshot while linking is in progress.");
    if (meta.pendingEpoch === meta.committedEpoch) return;
    const client = this.#client();
    const packed = await client.pack();
    if (packed.bytes > MAX_STATE_BYTES) {
      throw new SignalFailure(`Signal state is ${packed.bytes} bytes, over the ${MAX_STATE_BYTES} byte limit.`);
    }
    const plain = await client.packBytes();
    const actual = await sha256Hex(plain);
    if (actual !== packed.sha256) throw new SignalFailure("Signal state hash did not match the packed archive.");
    const generation = meta.generation + 1;
    const encrypted = await encryptState(plain, await importStateKey(this.env.STATE_ENCRYPTION_KEY), generation);
    await this.env.SIGNAL_STATE.put(`state/g/${generation}.bin`, encrypted);
    this.ctx.storage.sql.exec(
      "UPDATE meta SET generation = ?, content_sha256 = ?, committed_epoch = pending_epoch, last_snapshot_at = ?, last_error = NULL WHERE id = 1",
      generation,
      actual,
      Date.now(),
    );
    if (generation > 2) await this.env.SIGNAL_STATE.delete(`state/g/${generation - 2}.bin`);
    await client.startDaemon();
    await this.ctx.storage.deleteAlarm();
  }

  async #persistOrRetry(): Promise<void> {
    try {
      await this.#persist();
    } catch (error) {
      try {
        await this.#persist();
      } catch (persistError) {
        this.#setLastError(safeError(persistError));
        await this.ctx.storage.setAlarm(Date.now() + 30_000);
        throw new SignalFailure(safeError(error));
      }
    }
  }

  async #persistBestEffort(): Promise<void> {
    try {
      await this.#persist();
    } catch (error) {
      this.#setLastError(safeError(error));
      await this.ctx.storage.setAlarm(Date.now() + 30_000);
    }
  }

  async #refreshDirectory(client: ContainerClient): Promise<void> {
    const account = this.#requireAccount();
    const contactResult = await client.rpc("listContacts", { account, allRecipients: true });
    const groupResult = await client.rpc("listGroups", { account });
    this.#replaceContacts(contactsFromRpc(contactResult));
    this.#replaceGroups(groupsFromRpc(groupResult));
  }

  async #adoptContainerAccount(): Promise<void> {
    if (this.#readMeta().account) return;
    const health = await this.#client().health();
    const account = health.account_number ?? health.account_aci;
    if (!account) return;
    this.ctx.storage.sql.exec(
      `UPDATE meta SET account = ?, account_number = ?, account_aci = ?, linked_at = COALESCE(linked_at, ?), link_pending = 0 WHERE id = 1`,
      account,
      health.account_number,
      health.account_aci,
      Date.now(),
    );
  }

  async #waitForSupervisor(): Promise<void> {
    const deadline = Date.now() + 90_000;
    let last = "container did not open port 8080";
    while (Date.now() < deadline) {
      try {
        const health = await this.#client().health();
        if (health.ok && health.boot_id) return;
      } catch (error) {
        last = safeError(error);
      }
      await delay(500);
    }
    throw new SignalFailure(`signal-cli container was not ready within 90s: ${last}`);
  }

  async #setIdle(ms: number): Promise<void> {
    await this.#requireContainer().setInactivityTimeout(ms);
  }

  #ingest(payloads: unknown[]): number {
    const now = Date.now();
    this.#purgeExpired(now);
    let ingested = 0;
    for (const payload of payloads) {
      const effect = interpretEnvelope(payload);
      switch (effect.kind) {
        case "ignore":
          break;
        case "remote_delete":
          this.#applyRemoteDelete(effect.conversationId, effect.timestamp);
          break;
        case "message":
          if (this.#insertMessage(effect.message, now)) ingested += 1;
          break;
        default: {
          const unexpected: never = effect;
          throw new Error(`Unhandled envelope effect ${String(unexpected)}`);
        }
      }
    }
    return ingested;
  }

  #insertMessage(message: IncomingMessage, now: number): boolean {
    const existing = queryRows<{ id: number }>(
      this.ctx.storage.sql,
      "SELECT id FROM messages WHERE dedupe_key = ?",
      message.dedupeKey,
    );
    if (existing.length > 0) return false;
    this.ctx.storage.sql.exec(
      `INSERT INTO messages (
        dedupe_key, conversation_id, kind, sender, sender_name, timestamp, direction,
        body, attachment_count, expires_at, view_once, deleted, ingested_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      message.dedupeKey,
      message.conversationId,
      message.conversationKind,
      message.sender,
      message.senderName,
      message.timestamp,
      message.direction,
      message.body,
      message.attachmentCount,
      message.expiresAt,
      message.viewOnce ? 1 : 0,
      now,
    );
    this.#touchConversation(message);
    return true;
  }

  #touchConversation(message: IncomingMessage): void {
    const rows = queryRows<{ last_timestamp: number; unread: number }>(
      this.ctx.storage.sql,
      "SELECT last_timestamp, unread FROM conversations WHERE id = ?",
      message.conversationId,
    );
    const unreadAdd = message.direction === "in" ? 1 : 0;
    const existing = rows[0];
    if (!existing) {
      this.ctx.storage.sql.exec(
        "INSERT INTO conversations (id, kind, peer, last_timestamp, unread) VALUES (?, ?, ?, ?, ?)",
        message.conversationId,
        message.conversationKind,
        message.peer,
        message.timestamp,
        unreadAdd,
      );
      return;
    }
    this.ctx.storage.sql.exec(
      "UPDATE conversations SET last_timestamp = ?, unread = unread + ? WHERE id = ?",
      Math.max(existing.last_timestamp, message.timestamp),
      unreadAdd,
      message.conversationId,
    );
  }

  #applyRemoteDelete(conversationId: string, timestamp: number): void {
    this.ctx.storage.sql.exec(
      "UPDATE messages SET body = NULL, deleted = 1 WHERE conversation_id = ? AND timestamp = ? AND deleted = 0",
      conversationId,
      timestamp,
    );
  }

  #purgeExpired(now: number): void {
    this.ctx.storage.sql.exec(
      "UPDATE messages SET body = NULL WHERE expires_at IS NOT NULL AND expires_at <= ? AND body IS NOT NULL",
      now,
    );
  }

  #replaceContacts(rows: ContactRow[]): void {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM contacts");
    for (const contact of rows) {
      this.ctx.storage.sql.exec(
        `INSERT INTO contacts (recipient, number, uuid, username, name, profile_name, blocked, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        contact.recipient,
        contact.number,
        contact.uuid,
        contact.username,
        contact.name,
        contact.profileName,
        contact.blocked ? 1 : 0,
        now,
      );
    }
  }

  #replaceGroups(rows: GroupRow[]): void {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM groups");
    for (const group of rows) {
      this.ctx.storage.sql.exec(
        "INSERT INTO groups (group_id, name, description, member_count, updated_at) VALUES (?, ?, ?, ?, ?)",
        group.groupId,
        group.name,
        group.description,
        group.memberCount,
        now,
      );
    }
  }

  #queryContacts(query: string | null): ContactView[] {
    const pattern = query ? likePattern(query) : null;
    const rows = pattern
      ? queryRows<ContactSql>(
          this.ctx.storage.sql,
          `SELECT recipient, number, uuid, username, name, profile_name, blocked FROM contacts
           WHERE name LIKE ? ESCAPE '\\' OR profile_name LIKE ? ESCAPE '\\' OR number LIKE ? ESCAPE '\\'
              OR username LIKE ? ESCAPE '\\' OR uuid LIKE ? ESCAPE '\\' OR recipient LIKE ? ESCAPE '\\'
           ORDER BY COALESCE(name, profile_name, number, username, recipient) LIMIT 500`,
          pattern,
          pattern,
          pattern,
          pattern,
          pattern,
          pattern,
        )
      : queryRows<ContactSql>(
          this.ctx.storage.sql,
          `SELECT recipient, number, uuid, username, name, profile_name, blocked FROM contacts
           ORDER BY COALESCE(name, profile_name, number, username, recipient) LIMIT 500`,
        );
    return rows.map((row) => ({
      recipient: row.recipient,
      number: row.number,
      uuid: row.uuid,
      username: row.username,
      name: row.name,
      profileName: row.profile_name,
      blocked: row.blocked === 1,
    }));
  }

  #queryGroups(query: string | null): GroupView[] {
    const pattern = query ? likePattern(query) : null;
    const rows = pattern
      ? queryRows<GroupSql>(
          this.ctx.storage.sql,
          `SELECT group_id, name, description, member_count FROM groups
           WHERE name LIKE ? ESCAPE '\\' OR group_id LIKE ? ESCAPE '\\'
           ORDER BY COALESCE(name, group_id) LIMIT 500`,
          pattern,
          pattern,
        )
      : queryRows<GroupSql>(
          this.ctx.storage.sql,
          "SELECT group_id, name, description, member_count FROM groups ORDER BY COALESCE(name, group_id) LIMIT 500",
        );
    return rows.map((row) => ({
      groupId: row.group_id,
      name: row.name,
      description: row.description,
      memberCount: row.member_count,
    }));
  }

  #searchFts(query: string, limit: number): MessageRow[] {
    const match = toFtsQuery(query);
    if (!match) throw new SignalFailure("Search needs at least one letter or number.");
    return queryRows<MessageRow>(
      this.ctx.storage.sql,
      `SELECT m.id, m.conversation_id, m.timestamp, m.direction, m.sender, m.sender_name,
              m.body, m.attachment_count, m.view_once, m.deleted, m.expires_at
       FROM messages m
       JOIN messages_fts ON messages_fts.rowid = m.id
       WHERE messages_fts MATCH ?
       ORDER BY m.timestamp DESC
       LIMIT ?`,
      match,
      limit,
    );
  }

  #searchLike(query: string, limit: number): MessageRow[] {
    return queryRows<MessageRow>(
      this.ctx.storage.sql,
      `SELECT id, conversation_id, timestamp, direction, sender, sender_name, body,
              attachment_count, view_once, deleted, expires_at
       FROM messages
       WHERE body LIKE ? ESCAPE '\\'
       ORDER BY timestamp DESC
       LIMIT ?`,
      likePattern(query),
      limit,
    );
  }

  #noteLost(): void {
    const meta = this.#readMeta();
    if (meta.pendingEpoch === meta.committedEpoch) return;
    if (meta.account) {
      this.ctx.storage.sql.exec(
        "UPDATE meta SET committed_epoch = pending_epoch, state_warning = ?, link_pending = 0, last_error = ? WHERE id = 1",
        "ratchet_regression_risk",
        "The container stopped before new Signal session state was saved. Sending is blocked until you acknowledge the risk or reset and link again.",
      );
      return;
    }
    this.ctx.storage.sql.exec(
      "UPDATE meta SET committed_epoch = pending_epoch, link_pending = 0, last_error = ? WHERE id = 1",
      "A link or startup was interrupted before it was saved.",
    );
  }

  #assertRateLimit(): void {
    const meta = this.#readMeta();
    const now = Date.now();
    if (
      meta.sendWindowStart !== null &&
      now - meta.sendWindowStart < SEND_WINDOW_MS &&
      meta.sendCount >= SEND_LIMIT
    ) {
      throw new SignalFailure("Send rate limit reached (20 messages per 10 minutes).");
    }
  }

  #recordSend(): void {
    const meta = this.#readMeta();
    const now = Date.now();
    const reset = meta.sendWindowStart === null || now - meta.sendWindowStart >= SEND_WINDOW_MS;
    this.ctx.storage.sql.exec(
      "UPDATE meta SET send_count = ?, send_window_start = ? WHERE id = 1",
      reset ? 1 : meta.sendCount + 1,
      reset ? now : meta.sendWindowStart,
    );
  }

  #readMeta(): Meta {
    const row = queryRows<MetaRow>(this.ctx.storage.sql, "SELECT * FROM meta WHERE id = 1")[0];
    if (!row) throw new Error("Signal account metadata is missing");
    return {
      generation: row.generation,
      contentSha256: row.content_sha256,
      pendingEpoch: row.pending_epoch,
      committedEpoch: row.committed_epoch,
      account: row.account,
      accountAci: row.account_aci,
      accountNumber: row.account_number,
      deviceName: row.device_name,
      linkedAt: row.linked_at,
      lastReceiveAt: row.last_receive_at,
      lastSnapshotAt: row.last_snapshot_at,
      stateWarning: row.state_warning,
      lastError: row.last_error,
      bootId: row.boot_id,
      linkPending: row.link_pending === 1,
      sendWindowStart: row.send_window_start,
      sendCount: row.send_count,
    };
  }

  #status(phase: LinkPhase, uri: string | null): LinkStatus {
    const meta = this.#readMeta();
    const linked = meta.account !== null;
    return {
      linked,
      linkPhase: linked ? "linked" : phase,
      deviceLinkUri: linked ? null : uri,
      account: meta.account,
      accountAci: meta.accountAci,
      accountNumber: meta.accountNumber,
      stateWarning: meta.stateWarning,
      lastError: meta.lastError,
      generation: meta.generation,
      lastReceiveAt: meta.lastReceiveAt,
      lastSnapshotAt: meta.lastSnapshotAt,
    };
  }

  #requireAccount(): string {
    const account = this.#readMeta().account;
    if (!account) throw new SignalFailure("Signal is not linked yet. Open /link or call link_start.");
    return account;
  }

  #requireContainer(): Container {
    const container = getContainer(this.ctx);
    if (!container) throw new SignalFailure("No container is configured for SignalAccount.");
    return container;
  }

  #client(): ContainerClient {
    return new ContainerClient(this.#requireContainer().getTcpPort(8080));
  }

  #bump(): void {
    this.ctx.storage.sql.exec("UPDATE meta SET pending_epoch = pending_epoch + 1 WHERE id = 1");
  }

  #setLinkPending(pending: boolean): void {
    this.ctx.storage.sql.exec("UPDATE meta SET link_pending = ? WHERE id = 1", pending ? 1 : 0);
  }

  #setLastError(message: string): void {
    this.ctx.storage.sql.exec("UPDATE meta SET last_error = ? WHERE id = 1", message.slice(0, 500));
  }

  #setLastReceive(now: number): void {
    this.ctx.storage.sql.exec("UPDATE meta SET last_receive_at = ? WHERE id = 1", now);
  }

  #saveBoot(bootId: string): void {
    this.ctx.storage.sql.exec("UPDATE meta SET boot_id = ? WHERE id = 1", bootId);
  }
}

interface ContactSql {
  recipient: string;
  number: string | null;
  uuid: string | null;
  username: string | null;
  name: string | null;
  profile_name: string | null;
  blocked: number;
}

interface GroupSql {
  group_id: string;
  name: string | null;
  description: string | null;
  member_count: number;
}

function queryRows<T>(sql: SqlStorage, statement: string, ...bindings: (string | number | null)[]): T[] {
  return sql.exec(statement, ...bindings).toArray() as T[];
}

function skipped(meta: Meta, reason: string): ReceiveResult {
  return { skipped: true, reason, ingested: 0, linked: meta.account !== null, stateWarning: meta.stateWarning };
}

function warningMessage(warning: string): string {
  if (warning === "ratchet_regression_risk") {
    return "Sending is blocked because Signal session state may have gone backwards. Call acknowledge_state_warning if you accept that risk, or reset_device and link again.";
  }
  return `Sending is blocked: ${warning}`;
}

function sendParams(
  account: string,
  message: string,
  recipient: string | null,
  groupId: string | null,
): Record<string, unknown> {
  const params: Record<string, unknown> = { account, message };
  if (groupId) {
    params.groupId = groupId;
    return params;
  }
  if (!recipient) throw new SignalFailure("Provide exactly one of recipient or group_id.");
  if (recipient.startsWith("+") || UUID.test(recipient)) {
    params.recipient = [recipient];
    return params;
  }
  params.username = recipient;
  return params;
}

function timestampOf(result: unknown): number | null {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return null;
  const timestamp = Reflect.get(result, "timestamp");
  return typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : null;
}

function presentMessage(row: MessageRow, now: number): MessageView {
  const shown = presentBody(row, now);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    timestamp: row.timestamp,
    direction: asDirection(row.direction),
    sender: row.sender,
    senderName: row.sender_name,
    body: shown.body,
    truncated: shown.truncated,
    attachmentCount: row.attachment_count,
    viewOnce: row.view_once === 1,
    deleted: row.deleted === 1,
    expiresAt: row.expires_at,
  };
}

function presentBody(row: Pick<MessageRow, "body" | "deleted" | "view_once" | "expires_at" | "attachment_count">, now: number): {
  body: string | null;
  truncated: boolean;
} {
  if (row.deleted === 1) return { body: "[deleted]", truncated: false };
  if (row.view_once === 1) return { body: "[view-once message not stored]", truncated: false };
  if (row.expires_at !== null && row.expires_at <= now) return { body: "[expired message]", truncated: false };
  if (row.body === null && row.attachment_count > 0) {
    const noun = row.attachment_count === 1 ? "attachment" : "attachments";
    return { body: `[${row.attachment_count} ${noun} not stored]`, truncated: false };
  }
  const clipped = clip(row.body, MESSAGE_RETURN_CHARS);
  return { body: clipped.text, truncated: clipped.truncated };
}

function clip(value: string | null, max: number): { text: string | null; truncated: boolean } {
  if (value === null) return { text: null, truncated: false };
  if (value.length <= max) return { text: value, truncated: false };
  return { text: value.slice(0, max), truncated: true };
}

function asDirection(value: string): "in" | "out" {
  if (value === "in" || value === "out") return value;
  throw new Error(`Unexpected direction ${value}`);
}

function asKind(value: string): "direct" | "group" {
  if (value === "direct" || value === "group") return value;
  throw new Error(`Unexpected conversation kind ${value}`);
}

function assertConversationId(id: string): void {
  if (id.length < 3 || id.length > 200 || (!id.startsWith("direct:") && !id.startsWith("group:"))) {
    throw new SignalFailure("conversation_id must start with direct: or group:.");
  }
}

function cleanQuery(query: string | null): string | null {
  if (!query) return null;
  const trimmed = query.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 200) throw new SignalFailure("Query is too long.");
  return trimmed;
}

function clampLimit(value: number, fallback: number, max: number): number {
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}

function clampDrain(options?: ReceiveOptions): { minMs: number; idleMs: number; maxMs: number } {
  const minMs = clampNumber(options?.minMs ?? 8_000, 0, 20_000);
  const idleMs = clampNumber(options?.idleMs ?? 3_000, 500, 10_000);
  const maxMs = Math.max(clampNumber(options?.maxMs ?? 25_000, 1_000, 60_000), minMs);
  return { minMs, idleMs, maxMs };
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
