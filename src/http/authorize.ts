import {
  AuthorizationError,
  CimdFetchError,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";

import { verifyToken } from "../auth/token";
import { escapeHtml } from "../util";
import { html, page } from "./layout";

export async function authorize(request: Request, env: Env): Promise<Response> {
  const oauth = oauthHelpers(env);
  try {
    if (request.method === "GET") return renderConsent(request, oauth);
    if (request.method === "POST") return submitConsent(request, env, oauth);
    return new Response("Method not allowed", { status: 405 });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
      return html(page("Authorization", `<h1>Authorization</h1><p>${escapeHtml(message)}</p>`), {
        status: 400,
      });
    }
    throw error;
  }
}

async function renderConsent(request: Request, oauth: OAuthHelpers, errorText?: string): Promise<Response> {
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  const scopes = details.scope
    .map(
      (scope) =>
        `<label><input type="checkbox" name="scope" value="${escapeHtml(scope)}" checked> ${escapeHtml(scope)}</label>`,
    )
    .join("");
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself. Its name is not verified.";
  const loopback = details.redirectIsLoopback
    ? `<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>`
    : "";
  const failure = errorText ? `<p class="warn">${escapeHtml(errorText)}</p>` : "";
  const body = page(
    "Authorize",
    `<h1>Allow ${escapeHtml(details.clientName)}?</h1>
     <p>${origin} Tokens will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
     ${loopback}
     <p class="warn">This grants access to read and send Signal messages as your linked device.</p>
     ${failure}
     <form method="post">
       <input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">
       <label>Access token<input type="password" name="token" autocomplete="current-password" required></label>
       ${scopes}
       <div class="row">
         <button type="submit" name="decision" value="approve">Allow</button>
         <button class="ghost" type="submit" name="decision" value="deny">Deny</button>
       </div>
     </form>`,
  );
  consent.headers.set("content-type", "text/html; charset=utf-8");
  consent.headers.set("cache-control", "no-store");
  consent.headers.set("x-content-type-options", "nosniff");
  return new Response(body, { headers: consent.headers });
}

async function submitConsent(request: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  const form = await request.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    denied.headers.set("Location", denied.redirectTo);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const token = String(form.get("token") ?? "");
  if (!(await verifyToken(token, env.API_TOKEN ?? ""))) {
    return renderConsent(request, oauth, "Access token did not match.");
  }
  const scopes = [...new Set(["signal", ...form.getAll("scope").map((scope) => String(scope))])];
  const approved = await oauth.approveConsent(request, handle, { scope: scopes });
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: "owner",
    metadata: { auth: "oauth" },
    scope: approved.request.scope,
    props: { userId: "owner", auth: "oauth" },
  });
  approved.headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers: approved.headers });
}

function oauthHelpers(env: Env): OAuthHelpers {
  const carrier = env as Env & { OAUTH_PROVIDER?: OAuthHelpers };
  if (!carrier.OAUTH_PROVIDER) throw new Error("OAuth helpers were not injected");
  return carrier.OAUTH_PROVIDER;
}
