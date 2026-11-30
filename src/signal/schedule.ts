export function syncDue(
  lastSyncAt: number | null,
  now: number,
  intervalMinutes: number,
  force: boolean,
): boolean {
  if (force) return true;
  const interval = Number.isFinite(intervalMinutes) && intervalMinutes > 0 ? intervalMinutes : 30;
  if (lastSyncAt === null) return true;
  return now - lastSyncAt >= interval * 60_000;
}

export function canonicalResource(requestUrl: string, configured: string | undefined): string {
  const raw = configured?.trim();
  const base = raw && raw.length > 0 ? raw : new URL(requestUrl).origin;
  const withScheme = base.includes("://") ? base : `https://${base}`;
  const url = new URL(withScheme);
  url.hash = "";
  url.search = "";
  url.username = "";
  url.password = "";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw new Error("PUBLIC_BASE_URL must be an https origin, or http on localhost for wrangler dev");
  }
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/mcp";
  if (url.pathname.endsWith("/") && url.pathname !== "/") {
    url.pathname = url.pathname.replace(/\/+$/, "");
  }
  return url.href;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}
