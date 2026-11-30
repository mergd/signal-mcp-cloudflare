import { timingSafeEqual } from "./bytes";

const SESSION_SECONDS = 12 * 60 * 60;

export async function tokenMatches(provided: string, expected: string): Promise<boolean> {
  if (!expected || !provided) return false;
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return timingSafeEqual(new Uint8Array(left), new Uint8Array(right));
}

export async function requestAuthorized(request: Request, env: Env): Promise<boolean> {
  if (!env.MCP_AUTH_TOKEN) return false;
  const header = request.headers.get("Authorization");
  if (header?.startsWith("Bearer ")) {
    if (await tokenMatches(header.slice("Bearer ".length).trim(), env.MCP_AUTH_TOKEN)) return true;
  }
  const cookie = readCookie(request.headers.get("Cookie"), "signal_session");
  if (!cookie) return false;
  return sessionValid(cookie, env.MCP_AUTH_TOKEN, Math.floor(Date.now() / 1000));
}

export async function sessionCookie(token: string, secure: boolean): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const signature = await signSession(token, exp);
  const value = `${exp}.${base64Url(signature)}`;
  const secureFlag = secure ? "; Secure" : "";
  return `signal_session=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_SECONDS}${secureFlag}`;
}

async function sessionValid(cookie: string, token: string, nowSec: number): Promise<boolean> {
  const dot = cookie.indexOf(".");
  if (dot <= 0) return false;
  const exp = Number(cookie.slice(0, dot));
  if (!Number.isInteger(exp) || exp < nowSec) return false;
  const actual = base64UrlDecode(cookie.slice(dot + 1));
  if (!actual) return false;
  const expected = await signSession(token, exp);
  return timingSafeEqual(actual, expected);
}

async function signSession(token: string, exp: number): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const key = await crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v1.${exp}`)));
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return null;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function base64UrlDecode(value: string): Uint8Array | null {
  try {
    const padded = value.replaceAll("-", "+").replaceAll("/", "/");
    const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
    const binary = atob(padded + pad);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}
