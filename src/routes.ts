import { AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { currentUser } from "./auth";
import { publicOrigin } from "./config";
import { safeError } from "./errors";
import {
  htmlResponse,
  renderConsent,
  renderHome,
  renderLinkHub,
  renderMessage,
  renderSignalLinkPage,
  renderWhatsappLinkPage,
  STYLESHEET_PATH,
} from "./pages";
import stylesheet from "../generated/fldr-ui.css";
import { handleLogin, loginRedirect } from "./login";
import { cleanPhone } from "./whatsapp/config";
import type { LinkStatus as WhatsAppLinkStatus } from "./whatsapp/types";

export async function handleDefault(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/") return htmlResponse(renderHome(publicOrigin(env)));
  if (request.method === "GET" && url.pathname === STYLESHEET_PATH) {
    return new Response(stylesheet, {
      headers: { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" },
    });
  }
  if (request.method === "GET" && url.pathname === "/health") {
    return Response.json({ ok: true, services: ["signal", "whatsapp"] }, { headers: { "cache-control": "no-store" } });
  }
  if (url.pathname === "/login" || url.pathname === "/login/verify" || url.pathname === "/logout") {
    return handleLogin(request, env, url);
  }
  if (url.pathname === "/authorize") return handleAuthorize(request, env);
  if (url.pathname === "/link" || url.pathname.startsWith("/link/")) return handleLink(request, env, url);
  return htmlResponse(renderMessage("Not found", "That page does not exist."), 404);
}

async function handleLink(request: Request, env: Env, url: URL): Promise<Response> {
  const pathname = url.pathname;
  const user = await currentUser(request, env);
  if (!user) {
    if (request.method === "GET" && !pathname.endsWith("/status")) return loginRedirect(url);
    return Response.json({ error: "Sign in first." }, { status: 401 });
  }
  const signal = () => env.SIGNAL_ACCOUNT.getByName(user.account);
  const whatsapp = () => env.WHATSAPP_ACCOUNT.getByName(user.account);
  if (request.method === "GET" && pathname === "/link") {
    const [signalStatus, whatsappStatus] = await Promise.all([
      statusOrNull(() => signal().linkStatus()),
      statusOrNull<WhatsAppLinkStatus>(() => whatsapp().linkStatus(true)),
    ]);
    return htmlResponse(renderLinkHub(signalStatus, whatsappStatus, user.email));
  }
  const match = /^\/link\/(signal|whatsapp)(?:\/(start|status))?$/.exec(pathname);
  if (!match) return htmlResponse(renderMessage("Not found", "That page does not exist."), 404);
  const [, service, action] = match;
  const base = `/link/${service}`;
  if (request.method === "GET" && action === "status") {
    try {
      const status =
        service === "signal"
          ? await signal().linkStatus()
          : await whatsapp().linkStatus(true);
      return Response.json(status, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      return Response.json({ error: safeError(error) }, { status: 500 });
    }
  }
  if (request.method === "POST" && action === "start") {
    try {
      if (service === "signal") {
        await signal().linkStart();
      } else {
        const form = await request.formData();
        const phone = form.get("phone");
        await whatsapp().linkStart(cleanPhone(typeof phone === "string" ? phone : null));
      }
      return new Response(null, { status: 303, headers: { location: base } });
    } catch (error) {
      return htmlResponse(renderMessage("Linking failed", safeError(error)), 400);
    }
  }
  if (request.method === "GET" && !action) {
    try {
      if (service === "signal") {
        const status = await signal().linkStatus();
        return htmlResponse(renderSignalLinkPage(status, base));
      }
      const status = await whatsapp().linkStatus(true);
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
      const user = await currentUser(request, env);
      if (!user) return loginRedirect(new URL(request.url));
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
        userId: user.account,
        metadata: { source: "signal-and-whatsapp-mcp", email: user.email },
        scope,
        props: { userId: user.account, email: user.email, scope },
      });
      const headers = new Headers(approved.headers);
      headers.set("location", completed.redirectTo);
      return new Response(null, { status: 302, headers });
    }
    const user = await currentUser(request, env);
    if (!user) return loginRedirect(new URL(request.url));
    return await consentResponse(request, env, action, user.email);
  } catch (error) {
    return htmlResponse(renderMessage("Authorization failed", oauthMessage(error)), 400);
  }
}

async function consentResponse(request: Request, env: Env, action: string, email: string): Promise<Response> {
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
      email,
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
