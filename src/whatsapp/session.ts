import makeWASocket, {
  Browsers,
  DisconnectReason,
  isJidBroadcast,
  isJidStatusBroadcast,
  makeCacheableSignalKeyStore,
  type AuthenticationCreds,
  type BaileysEventMap,
  type CacheStore,
  type WASocket,
} from "@whiskeysockets/baileys";
import { memoryCache } from "./cache";
import {
  CONNECT_BUDGET_MS,
  IDLE_CLOSE_MS,
  LINK_BUDGET_MS,
  LINK_IDLE_MS,
  type SessionMode,
} from "./config";
import { safeError, WhatsAppFailure } from "../errors";
import { phoneOf } from "./jid";
import { silentLogger } from "./logger";
import { isRecord } from "../records";
import { sleep } from "../time";
import type { AuthState } from "./auth-state";
import type { MessageStore } from "./store";
import type { LinkPhase, LinkStatus } from "./types";

type Purpose = "link" | "sync";
type OpenResult = "open" | "restart" | "logged_out" | "closed" | "timeout";

export class Session {
  linking = false;
  lastError: string | null = null;
  private sock: WASocket | null = null;
  private open = false;
  private pending = false;
  private users = 0;
  private qr: string | null = null;
  private pairingCode: string | null = null;
  private pairingAsked = false;
  private lastTouch = 0;
  private dropping = false;
  private looping = false;
  private saveCreds: (() => Promise<void>) | null = null;
  private creds: AuthenticationCreds | null = null;
  private credChain: Promise<void> = Promise.resolve();
  private beat: ReturnType<typeof setTimeout> | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private linkTask: Promise<void> | null = null;
  private historyDone = false;
  private onActivity: () => void = () => {};
  private gate: Promise<void> = Promise.resolve();
  private ingested = 0;

  constructor(
    private readonly store: MessageStore,
    private readonly auth: AuthState,
    private readonly deviceName: string,
    private readonly mode: SessionMode,
    private readonly waitUntil: (promise: Promise<unknown>) => void,
    private readonly armAlarm: () => Promise<void>,
  ) {}

  status(includeQr: boolean): LinkStatus {
    if (this.linking) this.lastTouch = Date.now();
    const meta = this.store.meta();
    return {
      linked: meta.linked,
      linkPhase: this.phase(meta.linked),
      account: meta.accountJid,
      accountName: meta.accountName,
      phone: phoneOf(meta.accountJid),
      lastError: this.linking ? this.lastError : (this.lastError ?? meta.lastError),
      lastReceiveAt: meta.lastReceiveAt,
      mode: this.mode,
      qr: includeQr ? this.qr : null,
      pairingCode: this.pairingCode,
    };
  }

  beginLink(phone: string | null): Promise<LinkStatus> {
    if (this.store.meta().linked) throw new WhatsAppFailure("Already linked. Unlink before linking another device.");
    if (!this.linkTask) {
      const task = this.runLink(phone);
      this.linkTask = task;
      this.waitUntil(
        task.finally(() => {
          this.linkTask = null;
        }),
      );
    }
    return this.waitForHint();
  }

  async receive(budgetMs: number): Promise<{ ingested: number; historyTruncated: boolean }> {
    if (!this.store.meta().linked) throw new WhatsAppFailure("WhatsApp is not linked yet. Open /link.");
    if (this.linking) throw new WhatsAppFailure("A link is already in progress.");
    this.store.historyTruncated = false;
    let ingested = 0;
    await this.withSocket(async () => {
      ingested = await this.drain(budgetMs);
    });
    this.store.setLastReceive(Date.now());
    return { ingested, historyTruncated: this.store.historyTruncated };
  }

  async sendText(jid: string, text: string, quoted: { id: string; fromMe: boolean; participant: string | null; body: string | null } | null): Promise<{ id: string | null; timestamp: number }> {
    if (this.linking) throw new WhatsAppFailure("A link is in progress.");
    return this.withSocket(async (sock) => {
      const sent = await sock.sendMessage(
        jid,
        { text, linkPreview: null },
        quoted
          ? {
              quoted: {
                key: { remoteJid: jid, id: quoted.id, fromMe: quoted.fromMe, participant: quoted.participant ?? undefined },
                message: { conversation: quoted.body ?? "" },
              },
            }
          : undefined,
      );
      await this.flushCreds();
      return { id: sent?.key.id ?? null, timestamp: stampOf(sent?.messageTimestamp) };
    });
  }

  async markRead(jid: string, keys: { id: string; participant: string | null }[]): Promise<number> {
    if (keys.length === 0) return 0;
    if (this.linking) throw new WhatsAppFailure("A link is in progress.");
    await this.withSocket(async (sock) => {
      await sock.readMessages(
        keys.map((key) => ({
          remoteJid: jid,
          id: key.id,
          fromMe: false,
          participant: key.participant ?? undefined,
        })),
      );
      await this.flushCreds();
    });
    this.store.markChatRead(jid);
    return keys.length;
  }

  async react(jid: string, messageId: string, emoji: string, fromMe: boolean, participant: string | null): Promise<void> {
    if (this.linking) throw new WhatsAppFailure("A link is in progress.");
    await this.withSocket(async (sock) => {
      await sock.sendMessage(jid, {
        react: { text: emoji, key: { remoteJid: jid, id: messageId, fromMe, participant: participant ?? undefined } },
      });
      await this.flushCreds();
    });
  }

  async unlink(): Promise<void> {
    await this.exclusive(async () => {
      this.dropping = true;
      try {
        if (!this.open) await this.connectLoop("sync", null, Date.now() + CONNECT_BUDGET_MS);
        await this.sock?.logout("unlink");
      } finally {
        this.saveCreds = null;
        this.sock = null;
        this.open = false;
        this.auth.clear();
        this.store.markUnlinked(null);
        this.dropping = false;
        this.stopBeat();
      }
    });
  }

  async resetDevice(): Promise<void> {
    await this.exclusive(async () => {
      this.dropping = true;
      const sock = this.sock;
      if (sock) {
        try {
          await Promise.race([sock.logout("reset"), sleep(8_000).then(() => Promise.reject(new Error("logout timed out")))]);
        } catch {
          try {
            sock.end(undefined);
          } catch {
            // The socket is already gone.
          }
        }
      }
      this.saveCreds = null;
      this.sock = null;
      this.open = false;
      this.auth.clear();
      this.store.markUnlinked("Device state was deleted on this server.");
      this.dropping = false;
      this.stopBeat();
    });
  }

  ensureAlwaysOn(): void {
    if (this.mode !== "always_on" || this.looping) return;
    this.looping = true;
    this.waitUntil(this.alwaysLoop());
    this.waitUntil(this.armAlarm());
  }

  private async waitForHint(): Promise<LinkStatus> {
    const started = Date.now();
    while (Date.now() - started < 8_000) {
      if (this.qr || this.pairingCode || this.lastError) break;
      await sleep(200);
    }
    return this.status(true);
  }

  private async runLink(phone: string | null): Promise<void> {
    this.linking = true;
    this.qr = null;
    this.pairingCode = null;
    this.pairingAsked = false;
    this.lastTouch = Date.now();
    this.lastError = null;
    this.store.setLastError(null);
    const deadline = Date.now() + LINK_BUDGET_MS;
    try {
      await this.exclusive(() => this.connectLoop("link", phone, deadline));
      const me = this.creds?.me;
      this.store.markLinked(me?.id ?? null, me?.name && me.name !== "~" ? me.name : null);
      await this.drain(Math.min(40_000, Math.max(0, deadline - Date.now())));
      this.store.setLastReceive(Date.now());
    } catch (error) {
      this.lastError = safeError(error);
      this.store.setLastError(this.lastError);
    } finally {
      this.linking = false;
      this.qr = null;
      if (this.mode === "always_on" && this.store.meta().linked) this.ensureAlwaysOn();
      else await this.exclusive(() => this.closeSocket(true));
    }
  }

  private async withSocket<T>(fn: (sock: WASocket) => Promise<T>): Promise<T> {
    this.users += 1;
    this.cancelIdle();
    try {
      await this.exclusive(async () => {
        if (!this.open) await this.connectLoop("sync", null, Date.now() + CONNECT_BUDGET_MS);
      });
      const sock = this.sock;
      if (!sock || !this.open) throw new WhatsAppFailure("WhatsApp is not connected.");
      return await fn(sock);
    } finally {
      this.users -= 1;
      if (this.mode === "always_on") this.ensureAlwaysOn();
      this.scheduleIdle();
    }
  }

  private async connectLoop(purpose: Purpose, phone: string | null, deadline: number): Promise<void> {
    let restarts = 0;
    while (Date.now() < deadline) {
      const outcome = await this.openOnce(purpose, phone, deadline);
      switch (outcome) {
        case "open":
          return;
        case "restart":
          restarts += 1;
          await this.flushCreds();
          await this.closeSocket(false);
          if (restarts > 4) throw new WhatsAppFailure("WhatsApp kept restarting the connection.");
          continue;
        case "logged_out":
          this.dropping = true;
          this.saveCreds = null;
          this.auth.clear();
          this.store.markUnlinked("WhatsApp logged this device out.");
          this.dropping = false;
          throw new WhatsAppFailure("WhatsApp logged this device out. Link it again from /link.");
        case "timeout":
          throw new WhatsAppFailure(this.lastError ?? "Timed out waiting for WhatsApp.");
        case "closed":
          throw new WhatsAppFailure(this.lastError ?? "WhatsApp connection closed.");
        default: {
          const unreachable: never = outcome;
          throw new WhatsAppFailure(String(unreachable));
        }
      }
    }
    throw new WhatsAppFailure("Timed out waiting for WhatsApp.");
  }

  private openOnce(purpose: Purpose, phone: string | null, deadline: number): Promise<OpenResult> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setInterval> | null = null;
      const finish = (result: OpenResult) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearInterval(timer);
        resolve(result);
      };
      void this.startSocket(purpose, phone, finish).catch((error: unknown) => {
        this.lastError = safeError(error);
        finish("closed");
      });
      timer = setInterval(() => {
        if (Date.now() >= deadline) finish("timeout");
        if (purpose === "link" && (this.qr || this.pairingCode) && Date.now() - this.lastTouch > LINK_IDLE_MS) {
          this.lastError = "The link page was left idle, so the QR was closed.";
          finish("timeout");
        }
      }, 250);
    });
  }

  private async startSocket(purpose: Purpose, phone: string | null, finish: (result: OpenResult) => void): Promise<void> {
    const loaded = await this.auth.load();
    this.creds = loaded.creds;
    this.saveCreds = loaded.saveCreds;
    if (purpose === "sync" && !loaded.creds.registered) {
      throw new WhatsAppFailure("WhatsApp is not linked yet. Open /link.");
    }
    const version = await latestVersion();
    console.log(JSON.stringify({ event: "whatsapp_version", version }));
    const logger = silentLogger();
    const caches = socketCaches();
    this.store.resetHistoryCursor();
    this.historyDone = false;
    const sock = makeWASocket({
      auth: { creds: loaded.creds, keys: makeCacheableSignalKeyStore(loaded.keys, logger, caches.keys) },
      logger,
      browser: Browsers.macOS(this.deviceName),
      ...(version ? { version } : {}),
      printQRInTerminal: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => this.store.canTakeHistory(),
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      fireInitQueries: true,
      connectTimeoutMs: 20_000,
      defaultQueryTimeoutMs: 20_000,
      keepAliveIntervalMs: 25_000,
      msgRetryCounterCache: caches.retry,
      userDevicesCache: caches.devices,
      callOfferCache: caches.calls,
      placeholderResendCache: caches.placeholders,
      shouldIgnoreJid: (jid) => Boolean(isJidBroadcast(jid) || isJidStatusBroadcast(jid)),
      getMessage: async (key) => {
        const body = this.store.messageBody(key.remoteJid ?? "", key.id ?? "");
        if (!body) return undefined;
        return { conversation: body };
      },
    });
    this.sock = sock;
    this.open = false;
    this.pending = false;
    this.armBeat();
    sock.ev.on("creds.update", () => {
      if (this.dropping) return;
      this.queueCreds();
      if (loaded.creds.registered) {
        const me = loaded.creds.me;
        this.store.markLinked(me?.id ?? null, me?.name && me.name !== "~" ? me.name : null);
      }
    });
    sock.ev.on("connection.update", (update) => {
      if (update.qr) {
        this.qr = update.qr;
        this.onActivity();
        if (phone && !this.pairingAsked) {
          this.pairingAsked = true;
          void sock.requestPairingCode(phone).then(
            (code) => {
              this.pairingCode = code;
            },
            (error: unknown) => {
              this.lastError = safeError(error);
            },
          );
        }
      }
      if (update.receivedPendingNotifications) this.pending = true;
      if (update.connection === "open" && loaded.creds.registered) {
        this.open = true;
        finish("open");
      }
      if (update.connection === "close") {
        this.open = false;
        const code = disconnectCode(update.lastDisconnect?.error);
        if (code === DisconnectReason.restartRequired) finish("restart");
        else if (code === DisconnectReason.loggedOut) finish("logged_out");
        else {
          const detail = code === null ? "" : ` (${code})`;
          this.lastError = `${safeError(update.lastDisconnect?.error ?? new Error("connection closed"))}${detail}`;
          console.log(JSON.stringify({ event: "whatsapp_closed", code, message: this.lastError }));
          finish("closed");
        }
      }
    });
    sock.ev.process(async (events) => {
      await this.ingest(events);
    });
  }

  private async ingest(events: Partial<BaileysEventMap>): Promise<void> {
    const history = events["messaging-history.set"];
    if (history) {
      this.store.ingestChats(history.chats);
      this.store.ingestContacts(history.contacts);
      this.ingested += this.store.ingestMessages(history.messages, true);
      if (history.isLatest) this.historyDone = true;
      this.onActivity();
    }
    const chats = events["chats.upsert"];
    if (chats) {
      this.store.ingestChats(chats);
      this.onActivity();
    }
    const chatUpdates = events["chats.update"];
    if (chatUpdates) {
      this.store.ingestChats(chatUpdates.filter((chat) => typeof chat.id === "string"));
      this.onActivity();
    }
    const contacts = events["contacts.upsert"];
    if (contacts) {
      this.store.ingestContacts(contacts);
      this.onActivity();
    }
    const contactUpdates = events["contacts.update"];
    if (contactUpdates) {
      this.store.ingestContacts(contactUpdates.flatMap((contact) => (contact.id ? [{ ...contact, id: contact.id }] : [])));
      this.onActivity();
    }
    const upsert = events["messages.upsert"];
    if (upsert) {
      this.ingested += this.store.ingestMessages(upsert.messages, false);
      this.onActivity();
    }
    const deleted = events["messages.delete"];
    if (deleted && "keys" in deleted) {
      for (const key of deleted.keys) {
        if (key.remoteJid && key.id) this.store.redact(key.remoteJid, key.id);
      }
      this.onActivity();
    }
  }

  private async drain(budgetMs: number): Promise<number> {
    const startedCount = this.ingested;
    const started = Date.now();
    let quiet = Date.now();
    const wantHistory = this.store.canTakeHistory();
    this.onActivity = () => {
      quiet = Date.now();
    };
    try {
      while (Date.now() - started < budgetMs) {
        const historyReady = !wantHistory || this.historyDone || this.store.historyTruncated;
        if (this.pending && historyReady && Date.now() - quiet >= 2_500) break;
        await sleep(200);
      }
    } finally {
      this.onActivity = () => {};
      await this.flushCreds();
    }
    return this.ingested - startedCount;
  }

  private async alwaysLoop(): Promise<void> {
    let delay = 2_000;
    while (this.mode === "always_on") {
      try {
        if (!this.store.meta().linked) {
          await sleep(10_000);
          continue;
        }
        if (!this.open && !this.linking && this.users === 0) {
          await this.exclusive(() => this.connectLoop("sync", null, Date.now() + CONNECT_BUDGET_MS));
          await this.drain(15_000);
        }
        delay = 2_000;
        await sleep(5_000);
      } catch (error) {
        this.lastError = safeError(error);
        this.store.setLastError(this.lastError);
        await this.exclusive(() => this.closeSocket(true));
        await sleep(delay);
        delay = Math.min(30_000, delay * 2);
      }
    }
    this.looping = false;
  }

  private queueCreds(): void {
    const save = this.saveCreds;
    if (!save || this.dropping) return;
    this.credChain = this.credChain.then(save).catch((error: unknown) => {
      this.lastError = safeError(error);
    });
  }

  private async flushCreds(): Promise<void> {
    await this.credChain;
  }

  private async closeSocket(save: boolean): Promise<void> {
    this.stopBeat();
    const sock = this.sock;
    this.sock = null;
    this.open = false;
    this.pending = false;
    if (save && !this.dropping) await this.flushCreds();
    if (!sock) return;
    try {
      sock.end(undefined);
    } catch {
      // Already closed.
    }
  }

  private armBeat(): void {
    this.stopBeat();
    if (!this.sock) return;
    this.beat = setTimeout(() => {
      this.armBeat();
    }, 60_000);
  }

  private stopBeat(): void {
    if (this.beat !== null) clearTimeout(this.beat);
    this.beat = null;
  }

  private scheduleIdle(): void {
    this.cancelIdle();
    if (this.mode === "always_on" || this.linking || this.users > 0) return;
    this.idle = setTimeout(() => {
      this.waitUntil(
        this.exclusive(async () => {
          if (this.mode === "always_on" || this.linking || this.users > 0 || !this.sock) return;
          await this.closeSocket(true);
        }),
      );
    }, IDLE_CLOSE_MS);
  }

  private cancelIdle(): void {
    if (this.idle !== null) clearTimeout(this.idle);
    this.idle = null;
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.gate;
    let release: () => void = () => {};
    this.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private phase(linked: boolean): LinkPhase {
    if (linked) return "linked";
    if (this.linking) return "pending";
    if (this.lastError) return "error";
    return "idle";
  }
}

function socketCaches(): { keys: CacheStore; retry: CacheStore; devices: CacheStore; calls: CacheStore; placeholders: CacheStore } {
  return {
    keys: memoryCache(5 * 60_000),
    retry: memoryCache(60 * 60_000),
    devices: memoryCache(5 * 60_000),
    calls: memoryCache(5 * 60_000),
    placeholders: memoryCache(60 * 60_000),
  };
}

async function latestVersion(): Promise<[number, number, number] | null> {
  try {
    const response = await fetch("https://web.whatsapp.com/sw.js", {
      headers: { "user-agent": "Mozilla/5.0" },
    });
    if (!response.ok) return null;
    const match = (await response.text()).match(/client_revision\\?":\s*(\d+)/);
    const revision = Number(match?.[1]);
    if (!Number.isInteger(revision)) return null;
    return [2, 3000, revision];
  } catch {
    return null;
  }
}

function disconnectCode(error: unknown): number | null {
  if (!isRecord(error)) return null;
  if (typeof error.statusCode === "number") return error.statusCode;
  const output = error.output;
  if (isRecord(output) && typeof output.statusCode === "number") return output.statusCode;
  return null;
}

function stampOf(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value);
  if (isRecord(value) && typeof value.toNumber === "function") {
    const next: unknown = value.toNumber();
    if (typeof next === "number" && Number.isFinite(next)) return Math.floor(next);
  }
  return Math.floor(Date.now() / 1000);
}

