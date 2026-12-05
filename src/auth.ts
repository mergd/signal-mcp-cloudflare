import { timingSafeEqual } from "./bytes";
import { OWNER_ACCOUNT } from "./config";

const SESSION_SECONDS = 30 * 24 * 60 * 60;
const COOKIE = "mcp_session";
const ACCOUNT_PATTERN = /^(primary|u-[0-9a-f]{32})$/;

export interface User {
  account: string;
  email: string;
}

export async function tokenMatches(provided: string, expected: string): Promise<boolean> {
  if (!expected || !provided) return false;
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return timingSafeEqual(new Uint8Array(left), new Uint8Array(right));
}

export function normalizeEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@<>()",;:]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) return null;
  return email;
}

export function ownerEmail(env: Env): string | null {
  return normalizeEmail(env.OWNER_EMAIL);
}

export function emailAllowed(email: string, env: Env): boolean {
  if (email === ownerEmail(env)) return true;
  const domain = email.slice(email.lastIndexOf("@"));
  for (const entry of env.ALLOWED_EMAILS.split(",")) {
    const rule = entry.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*" || rule === email || (rule.startsWith("@") && rule === domain)) return true;
  }
  return false;
}

export async function accountForEmail(email: string, env: Env): Promise<string> {
  if (email === ownerEmail(env)) return OWNER_ACCOUNT;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`account|${email}`)));
  return `u-${[...digest.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function accountFromProps(props: Record<string, unknown>): string {
  const raw = props.userId === "owner" ? OWNER_ACCOUNT : props.userId;
  if (typeof raw !== "string" || !ACCOUNT_PATTERN.test(raw)) throw new Error("This grant has no account. Reconnect the MCP client.");
  return raw;
}

export async function currentUser(request: Request, env: Env): Promise<User | null> {
  const header = request.headers.get("Authorization");
  if (header?.startsWith("Bearer ") && env.MCP_AUTH_TOKEN) {
    if (await tokenMatches(header.slice("Bearer ".length).trim(), env.MCP_AUTH_TOKEN)) {
      return { account: OWNER_ACCOUNT, email: ownerEmail(env) ?? "owner" };
    }
  }
  const cookie = readCookie(request.headers.get("Cookie"), COOKIE);
  if (!cookie) return null;
  return readSession(cookie, env, Math.floor(Date.now() / 1000));
}

export async function sessionCookie(user: User, env: Env, secure: boolean): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = base64Url(new TextEncoder().encode(JSON.stringify({ a: user.account, e: user.email, x: exp })));
  const signature = base64Url(await sign(payload, env));
  return `${COOKIE}=${payload}.${signature}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_SECONDS}${secure ? "; Secure" : ""}`;
}

export function clearSessionCookie(secure: boolean): string {
  return `${COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

export function randomToken(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function hashToken(token: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

async function readSession(cookie: string, env: Env, nowSec: number): Promise<User | null> {
  const dot = cookie.indexOf(".");
  if (dot <= 0) return null;
  const payload = cookie.slice(0, dot);
  const actual = base64UrlDecode(cookie.slice(dot + 1));
  if (!actual || !timingSafeEqual(actual, await sign(payload, env))) return null;
  const bytes = base64UrlDecode(payload);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { a?: unknown; e?: unknown; x?: unknown };
    if (typeof parsed.x !== "number" || parsed.x < nowSec) return null;
    if (typeof parsed.a !== "string" || !ACCOUNT_PATTERN.test(parsed.a) || typeof parsed.e !== "string") return null;
    return { account: parsed.a, email: parsed.e };
  } catch {
    return null;
  }
}

async function sign(payload: string, env: Env): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`session|v2|${env.STATE_ENCRYPTION_KEY}`));
  const key = await crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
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
    const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}
