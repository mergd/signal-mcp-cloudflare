import { renderSVG } from "uqr";

import { clearSessionCookie, issueSession, readSession, sessionCookie } from "../auth/session";
import { bearerToken, verifyToken } from "../auth/token";
import { escapeHtml, errorMessage } from "../util";
import { containerStub } from "../signal/runtime";
import { html, page } from "./layout";

export async function handleLink(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/link/login" && request.method === "POST") return login(request, env);
  if (url.pathname === "/link/logout" && request.method === "POST") return logout(request);
  if (!(await authorized(request, env))) return loginPage();
  if (url.pathname === "/link/qr.svg" && request.method === "GET") return qr(request, env);
  if (url.pathname === "/link/start" && request.method === "POST") return start(request, env);
  if (url.pathname === "/link" && request.method === "GET") return statusPage(env);
  return new Response("Not found", { status: 404 });
}

async function statusPage(env: Env): Promise<Response> {
  try {
    const status = await containerStub(env).linkStatus();
    if (!status.linked && !status.deviceLinkUri) {
      return html(
        page(
          "Link Signal",
          `<h1>Link this server</h1>
           <p>Scan a linked-device QR from Signal on your phone. The container starts when you ask for the code, then goes back to sleep.</p>
           <form method="post" action="/link/start"><button type="submit">Create QR code</button></form>`,
        ),
      );
    }
    if (status.deviceLinkUri) {
      const svg = qrSvg(status.deviceLinkUri);
      return html(
        page(
          "Scan to link",
          `<h1>Scan to link</h1>
           <p>On your phone: Signal, Settings, Linked devices, Link new device.</p>
           <div class="qr">${svg}</div>
           <p class="uri">${escapeHtml(status.deviceLinkUri)}</p>
           <p>This page refreshes until the link finishes and the keys are saved.</p>`,
          3,
        ),
      );
    }
    return html(
      page(
        "Linked",
        `<h1>Linked</h1>
         <p>Account <strong>${escapeHtml(status.account ?? "unknown")}</strong> is stored at snapshot ${status.generation}.</p>
         <p>Message tools read the local archive. Sending, marking read, and syncing wake signal-cli.</p>`,
      ),
    );
  } catch (error) {
    return html(page("Link", `<h1>Link</h1><p>${escapeHtml(errorMessage(error))}</p>`), { status: 500 });
  }
}

async function start(request: Request, env: Env): Promise<Response> {
  try {
    await containerStub(env).startLink(env.SIGNAL_DEVICE_NAME);
    return Response.redirect(new URL("/link", request.url).href, 303);
  } catch (error) {
    return html(page("Link", `<h1>Link failed</h1><p>${escapeHtml(errorMessage(error))}</p>`), {
      status: 500,
    });
  }
}

async function qr(_request: Request, env: Env): Promise<Response> {
  const status = await containerStub(env).linkStatus();
  if (!status.deviceLinkUri) return new Response("No link in progress", { status: 404 });
  return new Response(qrSvg(status.deviceLinkUri), {
    headers: { "content-type": "image/svg+xml", "cache-control": "no-store" },
  });
}

function loginPage(message?: string): Response {
  const failure = message ? `<p class="warn">${escapeHtml(message)}</p>` : "";
  return html(
    page(
      "Sign in",
      `<h1>Sign in</h1>
       <p>Enter the access token for this server to show the linking QR.</p>
       ${failure}
       <form method="post" action="/link/login">
         <label>Access token<input type="password" name="token" autocomplete="current-password" required></label>
         <button type="submit">Continue</button>
       </form>`,
    ),
  );
}

async function login(request: Request, env: Env): Promise<Response> {
  const form = await request.formData();
  const token = String(form.get("token") ?? "");
  if (!(await verifyToken(token, env.API_TOKEN ?? ""))) return loginPage("Access token did not match.");
  const session = await issueSession(env.STATE_ENCRYPTION_KEY ?? "");
  const secure = new URL(request.url).protocol === "https:";
  return new Response(null, {
    status: 303,
    headers: { Location: "/link", "Set-Cookie": sessionCookie(session, secure) },
  });
}

function logout(request: Request): Response {
  const secure = new URL(request.url).protocol === "https:";
  return new Response(null, {
    status: 303,
    headers: { Location: "/link", "Set-Cookie": clearSessionCookie(secure) },
  });
}

async function authorized(request: Request, env: Env): Promise<boolean> {
  const bearer = bearerToken(request);
  if (bearer && (await verifyToken(bearer, env.API_TOKEN ?? ""))) return true;
  return readSession(request.headers.get("cookie"), env.STATE_ENCRYPTION_KEY ?? "");
}

export function qrSvg(value: string): string {
  return renderSVG(value, {
    ecc: "M",
    border: 2,
    pixelSize: 8,
    whiteColor: "#f6f1e7",
    blackColor: "#1c140c",
  });
}
