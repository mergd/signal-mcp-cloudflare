import {
  accountForEmail,
  clearSessionCookie,
  emailAllowed,
  hashToken,
  normalizeEmail,
  randomToken,
  sessionCookie,
} from "./auth";
import { ACCOUNT_PREFIX, OWNER_ACCOUNT, publicOrigin } from "./config";
import { safeError } from "./errors";
import { htmlResponse, renderCheckEmail, renderLogin, renderMessage, renderVerify } from "./pages";

const LINK_TTL_SECONDS = 15 * 60;
const RESEND_SECONDS = 60;
const MAGIC_PREFIX = "mcp-magic:";
const RATE_PREFIX = "mcp-magic-rate:";

interface PendingLogin {
  email: string;
  next: string;
}

export function safeNext(raw: string | null | undefined): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\")) return "/link";
  return raw;
}

export function loginRedirect(url: URL): Response {
  const next = `${url.pathname}${url.search}`;
  return new Response(null, { status: 302, headers: { location: `/login?next=${encodeURIComponent(next)}`, "cache-control": "no-store" } });
}

export async function handleLogin(request: Request, env: Env, url: URL): Promise<Response> {
  const secure = url.protocol === "https:";
  if (url.pathname === "/logout" && request.method === "POST") {
    return new Response(null, { status: 303, headers: { location: "/", "set-cookie": clearSessionCookie(secure) } });
  }
  if (url.pathname === "/login" && request.method === "GET") {
    return htmlResponse(renderLogin(null, safeNext(url.searchParams.get("next"))));
  }
  if (url.pathname === "/login" && request.method === "POST") {
    const form = await request.formData();
    const next = safeNext(stringField(form, "next"));
    const email = normalizeEmail(stringField(form, "email") ?? "");
    if (!email) return htmlResponse(renderLogin("Enter a valid email address.", next), 400);
    if (emailAllowed(email, env)) {
      try {
        await sendMagicLink(email, next, env);
      } catch (error) {
        console.log(JSON.stringify({ event: "magic_link_failed", message: safeError(error) }));
        return htmlResponse(renderLogin("The sign-in email could not be sent. Try again in a minute.", next), 502);
      }
    } else {
      console.log(JSON.stringify({ event: "magic_link_refused" }));
    }
    return htmlResponse(renderCheckEmail(email));
  }
  if (url.pathname === "/login/verify" && request.method === "GET") {
    const token = url.searchParams.get("token") ?? "";
    if (!token) return htmlResponse(renderMessage("Link incomplete", "Open the full link from the email."), 400);
    return htmlResponse(renderVerify(token));
  }
  if (url.pathname === "/login/verify" && request.method === "POST") {
    const form = await request.formData();
    const token = stringField(form, "token") ?? "";
    const key = `${MAGIC_PREFIX}${await hashToken(token)}`;
    const pending = token ? await env.OAUTH_KV.get<PendingLogin>(key, "json") : null;
    if (!pending) {
      return htmlResponse(renderMessage("Link expired", "That sign-in link was already used or has expired. Request a new one."), 400);
    }
    await env.OAUTH_KV.delete(key);
    if (!emailAllowed(pending.email, env)) return htmlResponse(renderMessage("Not allowed", "This email can no longer sign in."), 403);
    const account = await accountForEmail(pending.email, env);
    if (account !== OWNER_ACCOUNT) {
      await env.OAUTH_KV.put(`${ACCOUNT_PREFIX}${account}`, JSON.stringify({ email: pending.email, since: Date.now() }));
    }
    const headers = new Headers({ location: safeNext(pending.next), "cache-control": "no-store" });
    headers.append("set-cookie", await sessionCookie({ account, email: pending.email }, env, secure));
    return new Response(null, { status: 303, headers });
  }
  return htmlResponse(renderMessage("Not found", "That page does not exist."), 404);
}

async function sendMagicLink(email: string, next: string, env: Env): Promise<void> {
  const rateKey = `${RATE_PREFIX}${await hashToken(email)}`;
  if (await env.OAUTH_KV.get(rateKey)) return;
  await env.OAUTH_KV.put(rateKey, "1", { expirationTtl: RESEND_SECONDS });
  const token = randomToken();
  const pending: PendingLogin = { email, next };
  await env.OAUTH_KV.put(`${MAGIC_PREFIX}${await hashToken(token)}`, JSON.stringify(pending), { expirationTtl: LINK_TTL_SECONDS });
  const link = `${publicOrigin(env)}/login/verify?token=${encodeURIComponent(token)}`;
  await env.EMAIL.send({
    to: email,
    from: { email: env.EMAIL_FROM, name: "Signal & WhatsApp MCP" },
    subject: "Sign in to Signal & WhatsApp MCP",
    text: `Open this link to sign in. It works once and expires in 15 minutes.\n\n${link}\n\nIf you did not ask for this, ignore this email.`,
    html: `<p>Open this link to sign in. It works once and expires in 15 minutes.</p><p><a href="${link}">Sign in</a></p><p>If you did not ask for this, ignore this email.</p>`,
  });
}

export async function registeredAccounts(env: Env): Promise<string[]> {
  const accounts = new Set<string>([OWNER_ACCOUNT]);
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_KV.list({ prefix: ACCOUNT_PREFIX, cursor });
    for (const key of page.keys) accounts.add(key.name.slice(ACCOUNT_PREFIX.length));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return [...accounts];
}

function stringField(form: FormData, name: string): string | null {
  const value = form.get(name);
  return typeof value === "string" ? value : null;
}
