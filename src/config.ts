export const APP_NAME = "Relay";
export const OWNER_ACCOUNT = "primary";
export const ACCOUNT_PREFIX = "mcp-account:";
export const SEND_LIMIT = 20;
export const SEND_WINDOW_MS = 10 * 60 * 1000;
export const MESSAGE_STORE_CHARS = 16_000;
export const MESSAGE_RETURN_CHARS = 2_000;
export const PREVIEW_CHARS = 180;

export function publicOrigin(env: Env): string {
  let url: URL;
  try {
    url = new URL(env.PUBLIC_BASE_URL);
  } catch {
    throw new Error("PUBLIC_BASE_URL is not a valid URL");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("PUBLIC_BASE_URL must be an origin without credentials, a query, or a hash");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new Error("PUBLIC_BASE_URL must not include a path");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("PUBLIC_BASE_URL must use https, or http on localhost");
  }
  return url.origin;
}

export function resourceUrl(env: Env): string {
  return `${publicOrigin(env)}/mcp`;
}

export function cleanDeviceName(raw: string): string | null {
  const cleaned = raw.replace(/[^\w .-]/g, "").trim().slice(0, 40);
  return cleaned.length > 0 ? cleaned : null;
}

export function shouldReceive(lastReceiveAt: number | null, now: number, intervalMs: number): boolean {
  if (lastReceiveAt === null) return true;
  return now - lastReceiveAt >= intervalMs;
}

export function allowedHostnames(env: Env): string[] {
  return uniqueHosts(["localhost", "127.0.0.1", new URL(publicOrigin(env)).hostname]);
}

export function allowedOriginHostnames(env: Env): string[] {
  const extras = env.ALLOWED_ORIGINS.split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return uniqueHosts([
    "localhost",
    "127.0.0.1",
    new URL(publicOrigin(env)).hostname,
    "claude.ai",
    "claude.com",
    "chatgpt.com",
    "chat.openai.com",
    "cursor.com",
    "cursor.sh",
    ...extras,
  ]);
}

export function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function uniqueHosts(hosts: string[]): string[] {
  return [...new Set(hosts.map((host) => host.toLowerCase()))];
}
