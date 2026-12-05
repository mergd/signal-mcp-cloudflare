import { readBounded } from "../bytes";
import { MAX_STATE_BYTES } from "./config";
import { isRecord, stringOrNull } from "../records";
import type { LinkPhase } from "./types";

const SUPERVISOR_PORT = 8080;

export interface ContainerHealth {
  ok: true;
  boot_id: string;
  daemon: "running" | "starting" | "stopped";
  account: string | null;
  account_number: string | null;
  account_aci: string | null;
  link_phase: LinkPhase;
  link_error: string | null;
  device_link_uri: string | null;
}

export interface DrainResult {
  events: { seq: number; payload: unknown }[];
  throughSeq: number | null;
  overflow: boolean;
}

export class ContainerClient {
  constructor(private readonly fetcher: Fetcher) {}

  health(): Promise<ContainerHealth> {
    return this.#json("/health").then(parseHealth);
  }

  link(): Promise<ContainerHealth> {
    return this.#json("/v1/link").then(parseHealth);
  }

  async linkStart(deviceName: string): Promise<string> {
    const body = await this.#json("/v1/link/start", { device_name: deviceName });
    const uri = isRecord(body) ? stringOrNull(body.device_link_uri) : null;
    if (!uri) throw new Error("signal-cli did not return a link URI");
    return uri;
  }

  async rpc(method: string, params: Record<string, unknown>, timeoutS = 60): Promise<unknown> {
    const body = await this.#json("/v1/rpc", { method, params, timeout_s: timeoutS });
    return isRecord(body) && "result" in body ? body.result : null;
  }

  async drain(options: { minMs: number; idleMs: number; maxMs: number }): Promise<DrainResult> {
    const body = await this.#json("/v1/drain", {
      min_ms: options.minMs,
      idle_ms: options.idleMs,
      max_ms: options.maxMs,
    });
    if (!isRecord(body) || !Array.isArray(body.events)) throw new Error("container drain response was invalid");
    const events = body.events.flatMap((event) => {
      if (!isRecord(event) || typeof event.seq !== "number") return [];
      return [{ seq: event.seq, payload: event.payload }];
    });
    return {
      events,
      throughSeq: typeof body.through_seq === "number" ? body.through_seq : null,
      overflow: body.overflow === true,
    };
  }

  async ack(throughSeq: number): Promise<void> {
    await this.#json("/v1/drain/ack", { through_seq: throughSeq });
  }

  async initEmpty(): Promise<void> {
    await this.#json("/v1/state/init", {});
  }

  async stage(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const response = await this.fetcher.fetch(url("/v1/state/stage"), {
      method: "POST",
      headers: { "content-type": "application/gzip" },
      body: copy,
    });
    return parseHash(await readJson(response));
  }

  async commit(): Promise<void> {
    await this.#json("/v1/state/commit", {});
  }

  async pack(): Promise<{ sha256: string; bytes: number }> {
    return parseHash(await this.#json("/v1/state/pack", {}));
  }

  async packBytes(): Promise<Uint8Array> {
    const response = await this.fetcher.fetch(url("/v1/state/pack.bin"));
    if (!response.ok || !response.body) {
      throw new Error(`container state download failed (${response.status})`);
    }
    return readBounded(response.body, MAX_STATE_BYTES);
  }

  async startDaemon(): Promise<void> {
    await this.#json("/v1/daemon/start", {});
  }

  async #json(path: string, body?: unknown): Promise<unknown> {
    const response = await this.fetcher.fetch(url(path), {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return readJson(response);
  }
}

function url(path: string): string {
  return `http://signal:${String(SUPERVISOR_PORT)}${path}`;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const message = isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : `container request failed (${response.status})`;
    throw new Error(message);
  }
  return parsed;
}

function parseHash(value: unknown): { sha256: string; bytes: number } {
  if (!isRecord(value) || typeof value.sha256 !== "string" || typeof value.bytes !== "number") {
    throw new Error("container state hash was invalid");
  }
  return { sha256: value.sha256, bytes: value.bytes };
}

function parseHealth(value: unknown): ContainerHealth {
  if (!isRecord(value) || value.ok !== true || typeof value.boot_id !== "string") {
    throw new Error("container health response was invalid");
  }
  const daemon = value.daemon === "running" || value.daemon === "starting" || value.daemon === "stopped" ? value.daemon : "stopped";
  return {
    ok: true,
    boot_id: value.boot_id,
    daemon,
    account: stringOrNull(value.account),
    account_number: stringOrNull(value.account_number),
    account_aci: stringOrNull(value.account_aci),
    link_phase: parsePhase(value.link_phase),
    link_error: stringOrNull(value.link_error),
    device_link_uri: stringOrNull(value.device_link_uri),
  };
}

function parsePhase(value: unknown): LinkPhase {
  switch (value) {
    case "idle":
    case "pending":
    case "linked":
    case "error":
      return value;
    default:
      return "error";
  }
}
