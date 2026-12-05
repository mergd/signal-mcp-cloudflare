import { DurableObject } from "cloudflare:workers";
import { AuthState } from "./auth-state";
import { importStateKey } from "./cipher";
import {
  ALARM_MS,
  CRON_DRAIN_MS,
  TOOL_DRAIN_MS,
  cleanPhone,
  deviceName,
  historyDays,
  historyMessageCap,
  receiveIntervalMs,
  sessionMode,
  shouldReceive,
  type SessionMode,
} from "./config";
import { safeError, WhatsAppFailure } from "../errors";
import { phoneOf, toJid } from "./jid";
import { migrate } from "./schema";
import { Session } from "./session";
import { MessageStore, type Meta } from "./store";
import type {
  ChatView,
  ContactView,
  LinkStatus,
  MarkReadResult,
  MessageView,
  ReactionResult,
  ReceiveResult,
  ReceiveSkipReason,
  SendResult,
} from "./types";

const UNLINK_CONFIRM = "UNLINK-WHATSAPP";
const RESET_CONFIRM = "DELETE-WHATSAPP-DEVICE";

export class WhatsAppAccount extends DurableObject<Env> {
  #key: CryptoKey | null = null;
  #fts = false;
  #store: MessageStore | null = null;
  #session: Session | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.#fts = migrate(ctx.storage.sql);
      this.#key = await importStateKey(env.STATE_ENCRYPTION_KEY);
    });
  }

  async listChats(query: string | null, limit: number): Promise<{ chats: ChatView[] }> {
    await this.noteRead();
    return this.messages().listChats(query, clamp(limit, 1, 100));
  }

  async getChat(
    chat: string,
    limit: number,
    beforeTimestamp: number | null,
    beforeId: number | null,
    query: string | null,
  ): Promise<{ jid: string; messages: MessageView[] }> {
    await this.noteRead();
    return this.messages().getChat(toJid(chat), clamp(limit, 1, 100), beforeTimestamp, beforeId, query);
  }

  async searchMessages(query: string, limit: number, chat: string | null): Promise<{ messages: MessageView[] }> {
    await this.noteRead();
    const trimmed = query.trim();
    if (!trimmed) throw new WhatsAppFailure("A search query is required.");
    return this.messages().searchMessages(trimmed, clamp(limit, 1, 50), chat ? toJid(chat) : null);
  }

  async listContacts(query: string | null, limit: number): Promise<{ contacts: ContactView[] }> {
    await this.noteRead();
    return this.messages().listContacts(query, clamp(limit, 1, 200));
  }

  async sendMessage(to: string, text: string, replyTo: string | null): Promise<SendResult> {
    const jid = toJid(to);
    const body = text.trim();
    if (body.length < 1 || body.length > 4000) {
      throw new WhatsAppFailure("Message text must be 1 to 4000 characters.");
    }
    const store = this.messages();
    store.assertSend(Date.now());
    const quoted = replyTo ? store.quoteTarget(jid, replyTo) : null;
    if (replyTo && !quoted) throw new WhatsAppFailure("That reply target is not in the stored archive.");
    const sent = await this.live().sendText(
      jid,
      body,
      quoted && replyTo ? { id: replyTo, fromMe: quoted.fromMe, participant: quoted.participant, body: quoted.body } : null,
    );
    store.recordSend(Date.now());
    return { id: sent.id, timestamp: sent.timestamp, chatJid: jid };
  }

  async markRead(chat: string, messageIds: string[] | null): Promise<MarkReadResult> {
    const jid = toJid(chat);
    const store = this.messages();
    const keys =
      messageIds && messageIds.length > 0
        ? messageIds.slice(0, 50).map((id) => ({ id, participant: store.quoteTarget(jid, id)?.participant ?? null }))
        : store.recentIncoming(jid, 30);
    const marked = await this.live().markRead(jid, keys);
    return { marked, chatJid: jid };
  }

  async sendReaction(chat: string, messageId: string, emoji: string): Promise<ReactionResult> {
    const jid = toJid(chat);
    if (emoji.length > 16) throw new WhatsAppFailure("Reaction text must be at most 16 characters. An empty string removes a reaction.");
    const store = this.messages();
    store.assertSend(Date.now());
    const target = store.quoteTarget(jid, messageId);
    await this.live().react(jid, messageId, emoji, target?.fromMe ?? false, target?.participant ?? null);
    store.recordSend(Date.now());
    return { chatJid: jid, messageId, emoji };
  }

  async receiveNow(): Promise<ReceiveResult> {
    const result = await this.live().receive(TOOL_DRAIN_MS);
    const meta = this.messages().meta();
    return {
      skipped: false,
      reason: null,
      ingested: result.ingested,
      linked: meta.linked,
      lastReceiveAt: meta.lastReceiveAt,
      historyTruncated: result.historyTruncated,
    };
  }

  async receiveIfDue(now: number): Promise<ReceiveResult> {
    const mode = sessionMode(this.env);
    switch (mode) {
      case "always_on":
        this.live().ensureAlwaysOn();
        await this.armAlarm();
        break;
      case "on_demand": {
        const alarm = await this.ctx.storage.getAlarm();
        if (alarm !== null) await this.ctx.storage.deleteAlarm();
        break;
      }
      default: {
        const unreachable: never = mode;
        throw new WhatsAppFailure(String(unreachable));
      }
    }
    const meta = this.messages().meta();
    if (!meta.linked) return skipped(meta, "not_linked");
    if (this.#session?.linking) return skipped(meta, "link_in_progress");
    if (!shouldReceive(meta.lastReceiveAt, now, receiveIntervalMs(this.env))) return skipped(meta, "interval");
    try {
      const result = await this.live().receive(CRON_DRAIN_MS);
      const next = this.messages().meta();
      return {
        skipped: false,
        reason: null,
        ingested: result.ingested,
        linked: next.linked,
        lastReceiveAt: next.lastReceiveAt,
        historyTruncated: result.historyTruncated,
      };
    } catch (error) {
      this.messages().setLastError(safeError(error));
      throw error;
    }
  }

  async linkStatus(includeQr: boolean): Promise<LinkStatus> {
    if (this.#session) return this.#session.status(includeQr);
    const meta = this.messages().meta();
    return idleStatus(meta, sessionMode(this.env));
  }

  async linkStart(phone: string | null): Promise<LinkStatus> {
    return this.live().beginLink(cleanPhone(phone));
  }

  async unlink(confirm: string): Promise<{ unlinked: true }> {
    if (confirm !== UNLINK_CONFIRM) {
      throw new WhatsAppFailure(`Confirmation must be exactly ${UNLINK_CONFIRM}.`);
    }
    await this.live().unlink();
    return { unlinked: true };
  }

  async resetDevice(confirm: string): Promise<{ reset: true }> {
    if (confirm !== RESET_CONFIRM) {
      throw new WhatsAppFailure(`Confirmation must be exactly ${RESET_CONFIRM}.`);
    }
    await this.live().resetDevice();
    return { reset: true };
  }

  async alarm(): Promise<void> {
    if (sessionMode(this.env) !== "always_on") return;
    this.live().ensureAlwaysOn();
    await this.armAlarm();
  }

  private messages(): MessageStore {
    if (!this.#key) throw new WhatsAppFailure("Account storage is not ready.");
    if (!this.#store) {
      this.#store = new MessageStore(
        this.ctx.storage.sql,
        (run) => this.ctx.storage.transactionSync(run),
        this.#fts,
        historyMessageCap(this.env),
        historyDays(this.env),
      );
    }
    return this.#store;
  }

  private live(): Session {
    if (!this.#session) {
      const key = this.#key;
      if (!key) throw new WhatsAppFailure("Account storage is not ready.");
      this.#session = new Session(
        this.messages(),
        new AuthState(this.ctx.storage.sql, key),
        deviceName(this.env),
        sessionMode(this.env),
        (promise) => {
          this.ctx.waitUntil(promise);
        },
        () => this.armAlarm(),
      );
    }
    return this.#session;
  }

  private async noteRead(): Promise<void> {
    if (sessionMode(this.env) !== "always_on") return;
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null) await this.ctx.storage.setAlarm(Date.now() + 10_000);
  }

  private async armAlarm(): Promise<void> {
    if (sessionMode(this.env) !== "always_on") return;
    await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
  }
}

function skipped(meta: Meta, reason: ReceiveSkipReason): ReceiveResult {
  return {
    skipped: true,
    reason,
    ingested: 0,
    linked: meta.linked,
    lastReceiveAt: meta.lastReceiveAt,
    historyTruncated: false,
  };
}

function idleStatus(meta: Meta, mode: SessionMode): LinkStatus {
  let linkPhase: LinkStatus["linkPhase"] = "idle";
  if (meta.linked) linkPhase = "linked";
  else if (meta.lastError) linkPhase = "error";
  return {
    linked: meta.linked,
    linkPhase,
    account: meta.accountJid,
    accountName: meta.accountName,
    phone: phoneOf(meta.accountJid),
    lastError: meta.lastError,
    lastReceiveAt: meta.lastReceiveAt,
    mode,
    qr: null,
    pairingCode: null,
  };
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
