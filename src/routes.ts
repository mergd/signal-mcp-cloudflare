import { AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { requestAuthorized, sessionCookie, tokenMatches } from "./auth";
import { ACCOUNT_NAME, publicOrigin } from "./config";
import { safeError } from "./errors";
import {
  htmlResponse,
  renderAuthorizeLogin,
  renderConsent,
  renderHome,
  renderLinkHub,
  renderLogin,
  renderMessage,
  renderSignalLinkPage,
  renderWhatsappLinkPage,
} from "./pages";
import { cleanPhone } from "./whatsapp/config";
import type { LinkStatus as WhatsAppLinkStatus } from "./whatsapp/types";

export async function handleDefault(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/") return htmlResponse(renderHome(publicOrigin(env)));
  if (request.method === "GET" && url.pathname === "/health") {
    return Response.json({ ok: true, services: ["signal", "whatsapp"] }, { headers: { "cache-control": "no-store" } });
  }
  if (url.pathname === "/authorize") return handleAuthorize(request, env);
  if (url.pathname === "/link" || url.pathname.startsWith("/link/")) return handleLink(request, env, url.pathname);
  return htmlResponse(renderMessage("Not found", "That page does not exist."), 404);
}

async function handleLink(request: Request, env: Env, pathname: string): Promise<Response> {
  if (request.method === "POST" && pathname === "/link/session") {
    const form = await request.formData();
    const token = form.get("token");
    if (typeof token !== "string" || !(await tokenMatches(token, env.MCP_AUTH_TOKEN))) {
      return htmlResponse(renderLogin("That access token was not recognized.", "/link/session"), 401);
    }
    const headers = new Headers({ location: "/link" });
    headers.append("set-cookie", await sessionCookie(env.MCP_AUTH_TOKEN, new URL(request.url).protocol === "https:"));
    return new Response(null, { status: 303, headers });
  }
  if (!(await requestAuthorized(request, env))) {
    return htmlResponse(renderLogin(null, "/link/session"));
  }
  if (request.method === "GET" && pathname === "/link") {
    const [signal, whatsapp] = await Promise.all([
      statusOrNull(() => env.SIGNAL_ACCOUNT.getByName(ACCOUNT_NAME).linkStatus()),
      statusOrNull<WhatsAppLinkStatus>(() => env.WHATSAPP_ACCOUNT.getByName(ACCOUNT_NAME).linkStatus(true)),
    ]);
    return htmlResponse(renderLinkHub(signal, whatsapp));
  }
  const match = /^\/link\/(signal|whatsapp)(?:\/(start|status))?$/.exec(pathname);
  if (!match) return htmlResponse(renderMessage("Not found", "That page does not exist."), 404);
  const [, service, action] = match;
  const base = `/link/${service}`;
  if (request.method === "GET" && action === "status") {
    try {
      const status =
        service === "signal"
          ? await env.SIGNAL_ACCOUNT.getByName(ACCOUNT_NAME).linkStatus()
          : await env.WHATSAPP_ACCOUNT.getByName(ACCOUNT_NAME).linkStatus(true);
      return Response.json(status, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      return Response.json({ error: safeError(error) }, { status: 500 });
    }
  }
  if (request.method === "POST" && action === "start") {
    try {
      if (service === "signal") {
        await env.SIGNAL_ACCOUNT.getByName(ACCOUNT_NAME).linkStart();
      } else {
        const form = await request.formData();
        const phone = form.get("phone");
        await env.WHATSAPP_ACCOUNT.getByName(ACCOUNT_NAME).linkStart(cleanPhone(typeof phone === "string" ? phone : null));
      }
      return new Response(null, { status: 303, headers: { location: base } });
    } catch (error) {
      return htmlResponse(renderMessage("Linking failed", safeError(error)), 400);
    }
  }
  if (request.method === "GET" && !action) {
    try {
      if (service === "signal") {
        const status = await env.SIGNAL_ACCOUNT.getByName(ACCOUNT_NAME).linkStatus();
        return htmlResponse(renderSignalLinkPage(status, base));
      }
      const status = await env.WHATSAPP_ACCOUNT.getByName(ACCOUNT_NAME).linkStatus(true);
      return htmlResponse(renderWhatsappLinkPage(status, base));
    } catch (error) {
      return htmlResponse(renderMessage("Link status unavailable", safeError(error)), 500);
    }
  }
  return htmlResponse(renderMessage("Not found", "That page does not exist."), 404);
}

async function statusOrNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  const action = `/authorize${new URL(request.url).search}`;
  try {
    if (request.method === "POST") {
      const form = await request.formData();
      const stage = form.get("stage");
      if (stage === "token") {
        const token = form.get("token");
        if (typeof token !== "string" || !(await tokenMatches(token, env.MCP_AUTH_TOKEN))) {
          return htmlResponse(renderAuthorizeLogin("That access token was not recognized.", action), 401);
        }
        const page = await consentResponse(request, env, action);
        page.headers.append("set-cookie", await sessionCookie(env.MCP_AUTH_TOKEN, new URL(request.url).protocol === "https:"));
        return page;
      }
      if (!(await requestAuthorized(request, env))) {
        return htmlResponse(renderAuthorizeLogin("Sign in with the access token first.", action), 401);
      }
      const handle = form.get("handle");
      if (typeof handle !== "string" || handle.length === 0) {
        return htmlResponse(renderMessage("Consent expired", "Start the connection again."), 400);
      }
      const oauth = oauthOf(env);
      if (form.get("decision") === "deny") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(request, handle);
      const scope = grantableScopes(approved.request.scope);
      const completed = await oauth.completeAuthorization({
        request: approved.request,
        userId: "owner",
        metadata: { source: "signal-and-whatsapp-mcp" },
        scope,
        props: { userId: "owner", scope },
      });
      const headers = new Headers(approved.headers);
      headers.set("location", completed.redirectTo);
      return new Response(null, { status: 302, headers });
    }
    if (!(await requestAuthorized(request, env))) return htmlResponse(renderAuthorizeLogin(null, action));
    return await consentResponse(request, env, action);
  } catch (error) {
    return htmlResponse(renderMessage("Authorization failed", oauthMessage(error)), 400);
  }
}

async function consentResponse(request: Request, env: Env, action: string): Promise<Response> {
  const oauth = oauthOf(env);
  const authRequest = await oauth.parseAuthRequest(request);
  const description = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  const body = renderConsent(
    {
      clientName: description.clientName,
      clientDomain: description.clientDomain ?? null,
      redirectHost: description.redirectHost,
      redirectIsLoopback: description.redirectIsLoopback,
      scope: description.scope,
      handle: consent.handle,
    },
    action,
  );
  return htmlResponse(body, 200, consent.headers);
}

function oauthOf(env: Env): OAuthHelpers {
  const helpers = (env as Env & { OAUTH_PROVIDER?: OAuthHelpers }).OAUTH_PROVIDER;
  if (!helpers) throw new Error("OAuth helpers are unavailable");
  return helpers;
}

function grantableScopes(requested: string[]): string[] {
  const allowed = new Set(["mcp:read", "mcp:write", "offline_access"]);
  const granted = requested.filter((scope) => allowed.has(scope));
  if (!granted.includes("mcp:read")) granted.unshift("mcp:read");
  return granted;
}

function oauthMessage(error: unknown): string {
  if (error instanceof CimdFetchError) return "The app's metadata document could not be loaded.";
  if (error instanceof AuthorizationError) return error.message;
  return safeError(error);
}
