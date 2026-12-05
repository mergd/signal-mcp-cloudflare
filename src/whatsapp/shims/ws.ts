import { EventEmitter } from "node:events";
import { Buffer } from "node:buffer";

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

interface ClientOptions {
  origin?: string;
  headers?: Record<string, string | number | readonly string[] | undefined>;
  handshakeTimeout?: number;
  timeout?: number;
}

type SendCallback = (error?: Error) => void;

/**
 * Node's `ws` speaks TCP. Workers only have the platform WebSocket, and the
 * fetch upgrade path is what lets us set Origin (WhatsApp requires it) without
 * asking for permessage-deflate.
 */
export class WebSocket extends EventEmitter {
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;
  static WebSocket: typeof WebSocket;

  readonly url: string;
  readyState = CONNECTING;
  protocol = "";
  binaryType: "arraybuffer" | "nodebuffer" = "nodebuffer";
  bufferedAmount = 0;

  #raw: globalThis.WebSocket | null = null;

  constructor(address: string | URL, protocols?: unknown, options?: unknown) {
    super();
    this.url = typeof address === "string" ? address : address.toString();
    const clientOptions = readOptions(protocols, options);
    void this.#connect(clientOptions);
  }

  send(data: unknown, optionsOrCallback?: unknown, maybeCallback?: unknown): void {
    const callback = readCallback(optionsOrCallback, maybeCallback);
    const socket = this.#raw;
    if (!socket || this.readyState !== OPEN) {
      callback?.(new Error("WebSocket is not open"));
      return;
    }
    try {
      socket.send(toPayload(data));
      this.bufferedAmount = 0;
      callback?.();
    } catch (error) {
      const wrapped = error instanceof Error ? error : new Error("WebSocket send failed");
      callback?.(wrapped);
      this.emit("error", wrapped);
    }
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === CLOSED || this.readyState === CLOSING) return;
    this.readyState = CLOSING;
    try {
      if (code === undefined) this.#raw?.close();
      else this.#raw?.close(code, reason);
    } catch {
      this.readyState = CLOSED;
      this.emit("close", code ?? 1006, Buffer.from(reason ?? ""));
    }
  }

  terminate(): void {
    this.close(1006, "");
  }

  ping(): void {}

  pong(): void {}

  async #connect(options: ClientOptions): Promise<void> {
    await Promise.resolve();
    const timeoutMs = options.handshakeTimeout ?? options.timeout ?? 20_000;
    const timer = setTimeout(() => {
      if (this.readyState === CONNECTING) {
        const error = new Error("WebSocket handshake timed out");
        this.readyState = CLOSED;
        this.emit("error", error);
        this.emit("close", 1006, Buffer.from("timeout"));
      }
    }, timeoutMs);
    try {
      const headers = new Headers();
      headers.set("Upgrade", "websocket");
      if (options.origin) headers.set("Origin", options.origin);
      headers.set(
        "User-Agent",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      );
      if (options.headers) {
        for (const [name, value] of Object.entries(options.headers)) {
          if (value === undefined) continue;
          headers.set(name, Array.isArray(value) ? value.join(", ") : String(value));
        }
      }
      const response = await fetch(httpUrl(this.url), { headers });
      const socket = response.webSocket;
      if (!socket) throw new Error(`WebSocket upgrade failed (${response.status})`);
      socket.accept();
      if (this.readyState !== CONNECTING) {
        socket.close(1000, "closed");
        return;
      }
      this.#raw = socket;
      this.readyState = OPEN;
      this.protocol = socket.protocol ?? "";
      socket.binaryType = "arraybuffer";
      socket.addEventListener("message", (event) => {
        void this.#onMessage(event.data);
      });
      socket.addEventListener("close", (event) => {
        this.readyState = CLOSED;
        this.#raw = null;
        this.emit("close", event.code, Buffer.from(event.reason));
      });
      socket.addEventListener("error", () => {
        const error = new Error("WebSocket error");
        this.emit("error", error);
      });
      this.emit("open");
    } catch (error) {
      if (this.readyState === CLOSED) return;
      this.readyState = CLOSED;
      const wrapped = error instanceof Error ? error : new Error("WebSocket connection failed");
      this.emit("error", wrapped);
      this.emit("close", 1006, Buffer.from(wrapped.message));
    } finally {
      clearTimeout(timer);
    }
  }

  async #onMessage(data: unknown): Promise<void> {
    if (typeof data === "string") {
      this.emit("message", Buffer.from(data), false);
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.emit("message", Buffer.from(data), true);
      return;
    }
    if (ArrayBuffer.isView(data)) {
      this.emit("message", Buffer.from(data.buffer, data.byteOffset, data.byteLength), true);
      return;
    }
    if (data instanceof Blob) {
      this.emit("message", Buffer.from(await data.arrayBuffer()), true);
    }
  }
}

WebSocket.WebSocket = WebSocket;

export class WebSocketServer {
  constructor() {
    throw new Error("WebSocketServer is not available on Cloudflare Workers");
  }
}

export function createWebSocketStream(): never {
  throw new Error("createWebSocketStream is not available on Cloudflare Workers");
}

export default WebSocket;

function httpUrl(url: string): string {
  if (url.startsWith("wss://")) return `https://${url.slice("wss://".length)}`;
  if (url.startsWith("ws://")) return `http://${url.slice("ws://".length)}`;
  return url;
}

function readOptions(protocols: unknown, options: unknown): ClientOptions {
  if (isOptions(protocols)) return protocols;
  if (isOptions(options)) return options;
  return {};
}

function isOptions(value: unknown): value is ClientOptions {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCallback(first: unknown, second: unknown): SendCallback | undefined {
  if (typeof first === "function") return first as SendCallback;
  if (typeof second === "function") return second as SendCallback;
  return undefined;
}

function toPayload(data: unknown): string | ArrayBuffer | ArrayBufferView {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) return data;
  if (data instanceof Blob) throw new Error("send Blob through an ArrayBuffer");
  return String(data);
}
