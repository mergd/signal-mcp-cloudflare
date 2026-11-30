import { DurableObject } from "cloudflare:workers";

import {
  applyReads,
  insertMessages,
  markConversationRead,
  receiptTargets,
  replaceDirectory,
} from "../db/repository";
import { assertNever, clamp, errorMessage, logEvent, readPositiveInt } from "../util";
import { importStateKey } from "./crypto";
import { parseContacts, parseGroups } from "./directory";
import { effectsFromReceive, partitionEffects, type StoredMessage } from "./envelopes";
import { isContainerPhase, planEnsure, type ContainerHealth } from "./ensure";
import type { StatePointer } from "./generation";
import { rpcParams, sendParams, type SendRequest } from "./rpc";
import { syncDue } from "./schedule";
import { commitEncryptedState, loadEncryptedState, type ObjectStore } from "./state-store";

const LINK_SLEEP_MS = 8 * 60 * 1000;
const PRIMARY = "primary";

export interface AccountRecord {
  id: string;
}

export interface SyncResult {
  skipped: boolean;
  reason: "not_linked" | "interval" | "synced";
  ingested: number;
}

export interface LinkStatusResult {
  linked: boolean;
  account: string | null;
  generation: number;
  lastSyncAt: number | null;
  containerRunning: boolean;
  phase: string;
  deviceLinkUri: string | null;
  linkError: string | null;
}

interface SpoolEvent {
  id: string;
  params: unknown;
}

export function containerStub(env: Env): DurableObjectStub<SignalContainer> {
  return env.SIGNAL_CONTAINER.getByName(PRIMARY);
}

export class SignalContainer extends DurableObject<Env> {
  private tail: Promise<void> = Promise.resolve();
  private keyPromise: Promise<CryptoKey> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(sleepMs(env)));
    }
  }

  async sync(options: { force?: boolean; waitSeconds?: number } = {}): Promise<SyncResult> {
    return this.exclusive(() => this.syncLocked(options));
  }

  async sendMessage(input: SendRequest): Promise<{ timestamp: number | null }> {
    return this.exclusive(async () => {
      const health = await this.ensureReady();
      if (!health.account) throw new Error("Signal is not linked. Open /link and scan the QR code.");
      const result = await this.rpc("send", sendParams(input));
      const timestamp = timestampOf(result);
      if (timestamp) {
        await insertMessages(this.env.DB, [await outboundMessage(input, timestamp)], Date.now());
      }
      await this.commitSnapshot();
      logEvent("message_sent", { group: Boolean(input.groupId), timestamp });
      return { timestamp };
    });
  }

  async markRead(conversationId: string, timestamp?: number): Promise<{ receipts: number }> {
    return this.exclusive(async () => {
      const health = await this.ensureReady();
      if (!health.account) throw new Error("Signal is not linked. Open /link and scan the QR code.");
      const targets = await receiptTargets(this.env.DB, conversationId, timestamp ?? null);
      let receipts = 0;
      for (const target of targets) {
        await this.rpc("sendReceipt", {
          recipient: target.sender,
          targetTimestamp: target.timestamp,
          type: "read",
        });
        receipts += 1;
      }
      await markConversationRead(this.env.DB, conversationId, timestamp ?? null);
      await this.commitSnapshot();
      logEvent("marked_read", { receipts });
      return { receipts };
    });
  }

  async startLink(deviceName?: string): Promise<{ deviceLinkUri: string }> {
    return this.exclusive(async () => {
      await this.ensureReady();
      const name = (deviceName?.trim() || this.env.SIGNAL_DEVICE_NAME || "signal-mcp").slice(0, 60);
      const payload = await this.postJson("/admin/link/start", { deviceName: name });
      const deviceLinkUri = stringField(payload, "deviceLinkUri");
      if (!deviceLinkUri) throw new Error("signal-cli did not return a device link URI");
      await this.ctx.storage.put("link_watch", true);
      await this.armSleep(LINK_SLEEP_MS);
      await this.ctx.storage.setAlarm(Date.now() + 5_000);
      logEvent("link_started");
      return { deviceLinkUri };
    });
  }

  async linkStatus(): Promise<LinkStatusResult> {
    const account = await this.account();
    const pointer = await this.pointer();
    const lastSyncAt = (await this.ctx.storage.get<number>("last_sync_at")) ?? null;
    const running = Boolean(this.ctx.container?.running);
    if (!running) {
      return {
        linked: Boolean(account),
        account: account?.id ?? null,
        generation: pointer?.generation ?? 0,
        lastSyncAt,
        containerRunning: false,
        phase: account ? "asleep" : "unlinked",
        deviceLinkUri: null,
        linkError: null,
      };
    }
    let health = await this.health();
    if (health.dirty && health.phase !== "linking" && health.phase !== "link-error") {
      await this.exclusive(() => this.commitSnapshot());
      health = await this.health();
    }
    return {
      linked: Boolean(account) || Boolean(health.account),
      account: account?.id ?? health.account,
      generation: pointer?.generation ?? health.generation,
      lastSyncAt,
      containerRunning: true,
      phase: health.phase,
      deviceLinkUri: health.linkUri,
      linkError: health.linkError,
    };
  }

  async refreshDirectory(): Promise<{ contacts: number; groups: number }> {
    return this.exclusive(async () => {
      const health = await this.ensureReady();
      if (!health.account) throw new Error("Signal is not linked. Open /link and scan the QR code.");
      const contacts = parseContacts(await this.rpc("listContacts", {}));
      const groups = parseGroups(await this.rpc("listGroups", {}));
      await replaceDirectory(this.env.DB, contacts, groups, Date.now());
      if ((await this.health()).dirty) await this.commitSnapshot();
      return { contacts: contacts.length, groups: groups.length };
    });
  }

  async alarm(): Promise<void> {
    const watch = (await this.ctx.storage.get<boolean>("link_watch")) ?? false;
    if (!this.ctx.container?.running) {
      if (watch) {
        await this.ctx.storage.delete("link_watch");
        logEvent("link_interrupted", { reason: "container_stopped" });
      }
      return;
    }
    try {
      const health = await this.health();
      if (health.phase === "linking" || watch) await this.armSleep(LINK_SLEEP_MS);
      if (health.phase === "linking") {
        await this.ctx.storage.setAlarm(Date.now() + 5_000);
        return;
      }
      if (health.phase === "ready" && (health.dirty || watch || health.account)) {
        if (watch || health.dirty) {
          await this.sync({ force: true, waitSeconds: 12 });
        }
        if (watch) await this.ctx.storage.delete("link_watch");
        await this.armSleep(sleepMs(this.env));
        return;
      }
      if (health.phase === "link-error" && watch) {
        await this.ctx.storage.delete("link_watch");
        await this.armSleep(sleepMs(this.env));
      }
    } catch (error) {
      logEvent("alarm_failed", { message: errorMessage(error) });
      if (watch) await this.ctx.storage.setAlarm(Date.now() + 10_000);
    }
  }

  private async syncLocked(options: { force?: boolean; waitSeconds?: number }): Promise<SyncResult> {
    const account = await this.account();
    const lastSyncAt = (await this.ctx.storage.get<number>("last_sync_at")) ?? null;
    const interval = readPositiveInt(this.env.SYNC_INTERVAL_MINUTES, 30, 24 * 60);
    if (!options.force && !account) return { skipped: true, reason: "not_linked", ingested: 0 };
    if (!syncDue(lastSyncAt, Date.now(), interval, Boolean(options.force))) {
      return { skipped: true, reason: "interval", ingested: 0 };
    }
    const health = await this.ensureReady();
    if (!health.account) return { skipped: true, reason: "not_linked", ingested: 0 };
    const drained = await this.drain(clamp(options.waitSeconds ?? 20, 5, 60));
    const effects = [];
    for (const event of drained) effects.push(...(await effectsFromReceive(event.params)));
    const { messages, reads } = partitionEffects(effects);
    const ingested = await insertMessages(this.env.DB, messages, Date.now());
    await applyReads(this.env.DB, reads);
    const contacts = parseContacts(await this.rpc("listContacts", {}));
    const groups = parseGroups(await this.rpc("listGroups", {}));
    await replaceDirectory(this.env.DB, contacts, groups, Date.now());
    await this.commitSnapshot();
    await this.ack(drained.map((event) => event.id));
    await this.ctx.storage.put("last_sync_at", Date.now());
    await this.ctx.storage.put("account", { id: health.account });
    logEvent("sync_completed", { ingested, spool: drained.length });
    return { skipped: false, reason: "synced", ingested };
  }

  private async ensureReady(): Promise<ContainerHealth> {
    await this.startContainer();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const health = await this.waitForHealth();
      const action = planEnsure(health, await this.pointer());
      switch (action.type) {
        case "restore": {
          const pointer = await this.pointer();
          if (!pointer) throw new Error("Restore was planned without a committed snapshot");
          await this.restore(pointer);
          break;
        }
        case "init":
          await this.postEmpty("/admin/init");
          break;
        case "start":
          await this.postEmpty("/admin/start");
          break;
        case "snapshot-first":
          await this.commitSnapshot();
          break;
        case "linking":
        case "ready":
          return health;
        default:
          return assertNever(action);
      }
    }
    throw new Error("Signal container did not reach a consistent state");
  }

  private async startContainer(): Promise<void> {
    const container = this.ctx.container;
    if (!container) throw new Error("Signal container binding is not configured");
    // monitor() is intentionally not called: a pending monitor keeps this object
    // in memory for up to 15 minutes and bills Durable Object duration the whole time.
    if (!container.running) container.start({ enableInternet: true });
    await this.armSleep(sleepMs(this.env));
  }

  private async armSleep(timeoutMs: number): Promise<void> {
    const container = this.ctx.container;
    if (!container) return;
    await container.setInactivityTimeout(timeoutMs);
  }

  private async waitForHealth(): Promise<ContainerHealth> {
    const deadline = Date.now() + readPositiveInt(this.env.CONTAINER_READY_TIMEOUT_MS, 90_000, 180_000);
    let last = "container has not opened its port";
    while (Date.now() < deadline) {
      try {
        return await this.health();
      } catch (error) {
        last = errorMessage(error);
        await delay(300);
      }
    }
    throw new Error(`Signal container did not become healthy: ${last}`);
  }

  private async restore(pointer: StatePointer): Promise<void> {
    const plaintext = await loadEncryptedState({
      store: this.store(),
      key: await this.stateKey(),
      pointer,
    });
    const response = await this.containerFetch("/admin/restore", {
      method: "POST",
      headers: {
        "content-type": "application/gzip",
        "x-signal-generation": String(pointer.generation),
      },
      body: plaintext,
    });
    await assertOk(response);
    logEvent("state_restored", { generation: pointer.generation, bytes: plaintext.byteLength });
  }

  private async commitSnapshot(): Promise<StatePointer> {
    const response = await this.containerFetch("/admin/snapshot", { method: "POST" });
    await assertOk(response);
    const plaintext = new Uint8Array(await response.arrayBuffer());
    const previous = await this.pointer();
    const { pointer, drop } = await commitEncryptedState({
      store: this.store(),
      key: await this.stateKey(),
      previous,
      plaintext,
      now: Date.now(),
    });
    const health = await this.health().catch(() => null);
    await this.ctx.storage.transaction(async (txn) => {
      await txn.put("state_pointer", pointer);
      if (health?.account) await txn.put("account", { id: health.account } satisfies AccountRecord);
    });
    const marked = await this.containerFetch("/admin/mark-clean", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ generation: pointer.generation }),
    });
    await assertOk(marked);
    for (const key of drop) await this.env.STATE_BUCKET.delete(key);
    logEvent("snapshot_committed", { generation: pointer.generation, bytes: pointer.bytes });
    return pointer;
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const health = await this.health();
    const response = await this.containerFetch("/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method,
        params: rpcParams(method, params, health.account),
      }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(text.slice(0, 300) || "signal-cli RPC failed");
    const parsed = JSON.parse(text) as { result?: unknown; error?: { message?: string } };
    if (parsed.error?.message) throw new Error(parsed.error.message.slice(0, 300));
    return parsed.result ?? null;
  }

  private async drain(waitSeconds: number): Promise<SpoolEvent[]> {
    const response = await this.containerFetch(`/admin/drain?wait=${waitSeconds}`, { method: "POST" });
    const payload = await readJson(response);
    const events = payload.events;
    if (!Array.isArray(events)) return [];
    return events.flatMap((event) => {
      const record = asRecord(event);
      const id = stringField(record, "id");
      if (!record || !id) return [];
      return [{ id, params: record.params }];
    });
  }

  private async ack(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.postJson("/admin/ack", { ids });
  }

  private async health(): Promise<ContainerHealth> {
    const response = await this.containerFetch("/health");
    const payload = await readJson(response);
    const phase = stringField(payload, "phase");
    if (!phase || !isContainerPhase(phase)) throw new Error("Container health phase is missing");
    return {
      phase,
      dirty: payload.dirty === true,
      generation: typeof payload.generation === "number" ? payload.generation : 0,
      account: stringField(payload, "account"),
      linkUri: stringField(payload, "linkUri"),
      linkError: stringField(payload, "linkError"),
      spool: typeof payload.spool === "number" ? payload.spool : 0,
      daemon: payload.daemon === true,
    };
  }

  private async postEmpty(path: string): Promise<void> {
    const response = await this.containerFetch(path, { method: "POST" });
    await assertOk(response);
  }

  private async postJson(path: string, body: unknown): Promise<Record<string, unknown>> {
    const response = await this.containerFetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return readJson(response);
  }

  private containerFetch(path: string, init?: RequestInit): Promise<Response> {
    const container = this.ctx.container;
    if (!container) throw new Error("Signal container binding is not configured");
    return container.getTcpPort(8080).fetch(`http://signal${path}`, init);
  }

  private async pointer(): Promise<StatePointer | null> {
    return (await this.ctx.storage.get<StatePointer>("state_pointer")) ?? null;
  }

  private async account(): Promise<AccountRecord | null> {
    return (await this.ctx.storage.get<AccountRecord>("account")) ?? null;
  }

  private stateKey(): Promise<CryptoKey> {
    const secret = this.env.STATE_ENCRYPTION_KEY;
    if (!secret) throw new Error("STATE_ENCRYPTION_KEY is not set");
    this.keyPromise ??= importStateKey(secret);
    return this.keyPromise;
  }

  private store(): ObjectStore {
    const bucket = this.env.STATE_BUCKET;
    return {
      put: async (key, body) => {
        await bucket.put(key, body);
      },
      get: async (key) => {
        const object = await bucket.get(key);
        if (!object) return null;
        return new Uint8Array(await object.arrayBuffer());
      },
    };
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.then(operation, operation);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

async function outboundMessage(input: SendRequest, timestamp: number): Promise<StoredMessage> {
  const conversationId = input.groupId ? `group:${input.groupId}` : `dm:${input.recipient}`;
  const body = input.message;
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 12);
  return {
    id: `${conversationId}:${timestamp}:out:text:${hash}`,
    conversationId,
    conversationType: input.groupId ? "group" : "dm",
    sender: null,
    senderName: null,
    body,
    timestamp,
    direction: "out",
    read: true,
    kind: "text",
    quoteJson: null,
    attachmentsJson: null,
  };
}

function timestampOf(result: unknown): number | null {
  const record = asRecord(result);
  return typeof record?.timestamp === "number" ? record.timestamp : null;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!response.ok) throw new Error(text.slice(0, 300) || `Container request failed (${response.status})`);
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  const record = asRecord(parsed);
  if (!record) throw new Error("Container returned a non-object response");
  return record;
}

async function assertOk(response: Response): Promise<void> {
  if (response.ok) {
    await response.body?.cancel();
    return;
  }
  const text = await response.text();
  throw new Error(text.slice(0, 300) || `Container request failed (${response.status})`);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function sleepMs(env: Env): number {
  return readPositiveInt(env.CONTAINER_SLEEP_SECONDS, 60, 600) * 1000;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
