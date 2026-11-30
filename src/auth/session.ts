import { bytesEqual, sha256, utf8 } from "../util";

const SESSION_TTL_SECONDS = 12 * 60 * 60;

export async function sessionKey(secret: string): Promise<CryptoKey> {
  const material = await sha256(utf8(`signal-mcp-browser-session\0${secret}`));
  return crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

export async function issueSession(secret: string, now = Date.now()): Promise<string> {
  const exp = Math.floor(now / 1000) + SESSION_TTL_SECONDS;
  const payload = `v1.${exp}`;
  const key = await sessionKey(secret);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(payload)));
  return `${payload}.${base64Url(signature)}`;
}

export async function readSession(
  cookieHeader: string | null,
  secret: string,
  now = Date.now(),
): Promise<boolean> {
  if (!cookieHeader || !secret) return false;
  const raw = readCookie(cookieHeader, "signal_mcp_session");
  if (!raw) return false;
  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const exp = Number(parts[1]);
  const payload = `v1.${parts[1]}`;
  const signature = decodeBase64Url(parts[2] ?? "");
  if (!signature || !Number.isFinite(exp) || exp * 1000 <= now) return false;
  const key = await sessionKey(secret);
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(payload)));
  return bytesEqual(expected, signature);
}

export function sessionCookie(token: string, secure: boolean): string {
  const flags = ["HttpOnly", "SameSite=Lax", "Path=/", `Max-Age=${SESSION_TTL_SECONDS}`];
  if (secure) flags.push("Secure");
  return `signal_mcp_session=${token}; ${flags.join("; ")}`;
}

export function clearSessionCookie(secure: boolean): string {
  const flags = ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=0"];
  if (secure) flags.push("Secure");
  return `signal_mcp_session=; ${flags.join("; ")}`;
}

function readCookie(header: string, name: string): string | null {
  for (const part of header.split(";")) {
    const [rawName, ...rest] = part.trim().split("=");
    if (rawName === name) return rest.join("=");
  }
  return null;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeBase64Url(value: string): Uint8Array | null {
  try {
    const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}
