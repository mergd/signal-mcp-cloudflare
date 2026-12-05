import { renderSVG } from "uqr";
import type { LinkStatus as SignalLinkStatus } from "./signal/types";
import type { LinkStatus as WhatsAppLinkStatus } from "./whatsapp/types";

const CSS = `
:root { color-scheme: light; --paper: #f3efe4; --ink: #1c1915; --muted: #5e584e; --line: #e2d8c6; --card: #fffdf8; --accent: #9a3412; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; background: radial-gradient(1200px 500px at 10% -10%, #fff7ea, transparent 50%), var(--paper); color: var(--ink); font: 17px/1.5 "Iowan Old Style", Palatino, Georgia, serif; }
main { max-width: 42rem; margin: 0 auto; padding: 3.2rem 1.25rem 4rem; }
h1 { font-weight: 520; letter-spacing: -0.035em; font-size: 2.4rem; line-height: 1.1; margin: 0 0 0.6rem; }
h2 { font-size: 1.15rem; font-weight: 560; margin: 0 0 0.4rem; }
p, li { color: var(--ink); }
.muted { color: var(--muted); }
a { color: var(--accent); }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 20px; padding: 1.2rem 1.2rem 1.3rem; margin: 1rem 0; box-shadow: 0 16px 40px rgba(60, 40, 10, 0.05); }
label { display: block; font-size: 0.92rem; margin-bottom: 0.35rem; }
input { width: 100%; font: inherit; padding: 0.72rem 0.8rem; border-radius: 12px; border: 1px solid var(--line); background: white; }
.row { display: flex; gap: 0.6rem; flex-wrap: wrap; align-items: center; margin-top: 0.9rem; }
button { font: inherit; background: var(--ink); color: var(--paper); border: 0; border-radius: 999px; padding: 0.68rem 1.05rem; cursor: pointer; }
button.secondary { background: transparent; color: var(--ink); border: 1px solid var(--line); }
.error { color: var(--accent); }
code, .uri { font-family: "IBM Plex Mono", ui-monospace, monospace; font-size: 0.86rem; word-break: break-all; }
.code { display: block; font-size: 2rem; letter-spacing: 0.28em; margin: 0.4rem 0 0.2rem; font-family: "IBM Plex Mono", ui-monospace, monospace; }
.qr { width: min(100%, 280px); height: auto; background: white; border-radius: 12px; margin-top: 1rem; }
.qr svg { width: 100%; height: auto; display: block; }
`;

export function renderHome(origin: string): string {
  return layout(
    "Signal & WhatsApp MCP",
    `
    <h1>Signal &amp; WhatsApp MCP</h1>
    <p class="muted">A remote MCP server for your Signal and WhatsApp. Sign in with your email, link either app as a companion device, then connect Claude, ChatGPT, or Cursor. It sleeps between use and wakes on a schedule to keep both connections alive.</p>
    <div class="card">
      <h2>Connect</h2>
      <p>MCP endpoint</p>
      <p class="uri">${escapeHtml(`${origin}/mcp`)}</p>
      <p class="muted">Signal tools are prefixed <code>signal_</code>, WhatsApp tools are prefixed <code>whatsapp_</code>.</p>
    </div>
    <div class="card">
      <h2>Signal</h2>
      <p><a href="/link/signal">Link your Signal account</a></p>
    </div>
    <div class="card">
      <h2>WhatsApp</h2>
      <p><a href="/link/whatsapp">Link your WhatsApp account</a></p>
    </div>
    `,
  );
}

export function renderLinkHub(
  signal: SignalLinkStatus | null,
  whatsapp: WhatsAppLinkStatus | null,
  email: string,
): string {
  const signalState = signal
    ? signal.linked
      ? `Linked${signal.account ? ` as ${escapeHtml(signal.account)}` : ""}.`
      : signal.linkPhase === "pending"
        ? "Linking in progress."
        : "Not linked."
    : "Status unavailable.";
  const whatsappState = whatsapp
    ? whatsapp.linked
      ? `Linked${whatsapp.accountName || whatsapp.phone ? ` as ${escapeHtml(whatsapp.accountName || whatsapp.phone || "")}` : ""}.`
      : whatsapp.linkPhase === "pending"
        ? "Linking in progress."
        : "Not linked."
    : "Status unavailable.";
  return layout(
    "Link a service",
    `
    <h1>Link a service</h1>
    <p class="muted">Signed in as ${escapeHtml(email)}. Each service links separately. Linking one does not touch the other.</p>
    <div class="card">
      <h2>Signal</h2>
      <p class="muted">${signalState}</p>
      <p><a href="/link/signal">Open the Signal link page</a></p>
    </div>
    <div class="card">
      <h2>WhatsApp</h2>
      <p class="muted">${whatsappState}</p>
      <p><a href="/link/whatsapp">Open the WhatsApp link page</a></p>
    </div>
    <form method="post" action="/logout"><button class="secondary" type="submit">Sign out</button></form>
    `,
  );
}

export function renderLogin(error: string | null, next: string): string {
  return layout(
    "Sign in",
    `
    <h1>Sign in</h1>
    <p class="muted">Enter your email and we will send you a sign-in link. Your Signal and WhatsApp links belong to that email.</p>
    <form class="card" method="post" action="/login">
      ${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
      <input type="hidden" name="next" value="${escapeHtml(next)}">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="email" required>
      <div class="row"><button type="submit">Email me a link</button></div>
    </form>
    `,
  );
}

export function renderCheckEmail(email: string): string {
  return layout(
    "Check your email",
    `
    <h1>Check your email</h1>
    <p>If ${escapeHtml(email)} is allowed to sign in, a link is on its way. It works once and expires in 15 minutes.</p>
    <p class="muted">You can close this tab. The link opens where you left off.</p>
    `,
  );
}

export function renderVerify(token: string): string {
  return layout(
    "Finish signing in",
    `
    <h1>Finish signing in</h1>
    <form class="card" method="post" action="/login/verify">
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      <p class="muted">This extra step stops email scanners from using your link.</p>
      <div class="row"><button type="submit">Sign in</button></div>
    </form>
    `,
  );
}

export function renderSignalLinkPage(status: SignalLinkStatus, base: string): string {
  const qr = status.deviceLinkUri ? qrMarkup(status.deviceLinkUri) : "";
  const pending = status.linkPhase === "pending" && !status.linked;
  return layout(
    "Link Signal",
    `
    <h1>Link a Signal device</h1>
    <p class="muted">On your phone, open Signal, then Settings, then Linked devices, then scan this code. Keep this page open until it says the device is linked. <a href="/link">Back to both services.</a></p>
    ${status.stateWarning ? `<p class="error">${escapeHtml(status.stateWarning)}</p>` : ""}
    ${status.lastError && !status.linked ? `<p class="error">${escapeHtml(status.lastError)}</p>` : ""}
    <div class="card">
      ${
        status.linked
          ? `<h2>Linked</h2><p>This server is linked${status.account ? ` as ${escapeHtml(status.account)}` : ""}. The schedule keeps the device from going idle.</p>`
          : `<form method="post" action="${escapeHtml(`${base}/start`)}"><button type="submit">${pending ? "Start again" : "Start linking"}</button></form>`
      }
      ${
        qr
          ? `<div class="qr">${qr}</div><p class="uri">${escapeHtml(status.deviceLinkUri ?? "")}</p><p id="status" class="muted">Waiting for the scan.</p>`
          : `<p id="status" class="muted">${status.linked ? "You can close this page." : "No code yet."}</p>`
      }
    </div>
    ${pending ? signalPollScript(base) : ""}
    `,
    "#9a3412",
  );
}

export function renderWhatsappLinkPage(status: WhatsAppLinkStatus, base: string): string {
  const qr = status.qr ? qrMarkup(status.qr) : "";
  const pending = status.linkPhase === "pending" && !status.linked;
  const code = status.pairingCode;
  return layout(
    "Link WhatsApp",
    `
    <h1>Link a WhatsApp device</h1>
    <p class="muted">On your phone, open WhatsApp, then Settings, then Linked devices. This uses one of the four device slots. Keep this page open until it says the device is linked. <a href="/link">Back to both services.</a></p>
    ${status.lastError && !status.linked ? `<p class="error">${escapeHtml(status.lastError)}</p>` : ""}
    <div class="card" data-poll="${pending ? "1" : "0"}" data-qr="${escapeHtml(status.qr ?? "")}" data-code="${escapeHtml(code ?? "")}">
      ${
        status.linked
          ? `<h2>Linked</h2><p>This server is linked${status.accountName || status.phone ? ` as ${escapeHtml(status.accountName || status.phone || "")}` : ""}. The schedule checks in so WhatsApp keeps the device.</p>`
          : pending
            ? `<h2>Waiting for the phone</h2>`
            : `<form method="post" action="${escapeHtml(`${base}/start`)}">
              <label for="phone">Phone number, optional</label>
              <input id="phone" name="phone" inputmode="tel" autocomplete="tel" placeholder="Country code and number, for a pairing code">
              <p class="muted">Leave this blank to scan a QR code. Fill it in before starting if you want a pairing code instead.</p>
              <div class="row"><button type="submit">Start linking</button></div>
            </form>`
      }
      ${qr ? `<div class="qr">${qr}</div><p id="status" class="muted">Scan this from Linked devices.</p>` : ""}
      ${code ? `<p class="muted">Or, on the phone, choose Link with phone number and enter</p><p class="code">${escapeHtml(code)}</p>` : ""}
      ${!qr && !code ? `<p id="status" class="muted">${status.linked ? "You can close this page." : "No code yet."}</p>` : ""}
    </div>
    ${pending ? `<noscript><meta http-equiv="refresh" content="3"></noscript>${whatsappPollScript(base)}` : ""}
    `,
    "#146c43",
  );
}

export function renderMessage(title: string, message: string): string {
  return layout(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}

export interface ConsentView {
  clientName: string;
  clientDomain: string | null;
  redirectHost: string;
  redirectIsLoopback: boolean;
  scope: string[];
  handle: string;
  email: string;
}

export function renderConsent(view: ConsentView, action: string): string {
  const scopes = view.scope.length > 0 ? view.scope.map((scope) => `<li>${escapeHtml(scope)}</li>`).join("") : "<li>mcp:read</li>";
  return layout(
    "Allow access",
    `
    <h1>Allow access</h1>
    <p class="muted">This app will be able to read and, if you grant it, send your Signal and WhatsApp messages as you.</p>
    <form class="card" method="post" action="${escapeHtml(action)}">
      <input type="hidden" name="stage" value="consent">
      <input type="hidden" name="handle" value="${escapeHtml(view.handle)}">
      <p class="muted">Signed in as ${escapeHtml(view.email)}</p>
      <h2>${escapeHtml(view.clientName)}</h2>
      ${view.clientDomain ? `<p>Verified domain: ${escapeHtml(view.clientDomain)}</p>` : `<p class="muted">This name was supplied by the app and is not verified.</p>`}
      <p>Redirects to <strong>${escapeHtml(view.redirectHost)}</strong></p>
      ${view.redirectIsLoopback ? `<p class="error">The redirect goes to this computer. Any local app could be listening.</p>` : ""}
      <p>Requested access</p>
      <ul>${scopes}</ul>
      <div class="row">
        <button type="submit" name="decision" value="approve">Allow</button>
        <button class="secondary" type="submit" name="decision" value="deny">Deny</button>
      </div>
    </form>
    `,
  );
}

export function htmlResponse(body: string, status = 200, extra?: Headers): Response {
  const headers = extra ?? new Headers();
  if (!headers.has("content-type")) headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-robots-tag", "noindex");
  return new Response(body, { status, headers });
}

function layout(title: string, body: string, accent?: string): string {
  const style = accent ? ` style="--accent: ${accent}"` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${CSS}</style>
</head>
<body${style}><main>${body}</main></body>
</html>`;
}

function qrMarkup(value: string): string {
  const svg = renderSVG(value, {
    ecc: "M",
    border: 2,
    pixelSize: 6,
    whiteColor: "#fffdf8",
    blackColor: "#1c1915",
  });
  if (!svg.startsWith("<svg") || /<script/i.test(svg)) {
    throw new Error("QR renderer returned unexpected markup");
  }
  return svg;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function signalPollScript(base: string): string {
  return `<script>
async function poll() {
  const status = document.querySelector("#status");
  const response = await fetch("${base}/status", { headers: { accept: "application/json" } });
  if (!response.ok) {
    status.textContent = "Could not refresh status. Keep this page open and it will try again.";
    window.setTimeout(poll, 3000);
    return;
  }
  const data = await response.json();
  if (data.linked) {
    const who = data.account || data.accountAci || "your account";
    status.textContent = "Linked as " + who + ". You can close this page.";
    return;
  }
  if (data.linkPhase === "error") {
    status.textContent = data.lastError || "Linking failed. Start again.";
    return;
  }
  status.textContent = "Waiting for the scan from Signal, Settings, Linked devices.";
  window.setTimeout(poll, 2000);
}
poll();
</script>`;
}

function whatsappPollScript(base: string): string {
  return `<script>
async function poll() {
  const root = document.querySelector("[data-poll]");
  const status = document.querySelector("#status");
  const currentQr = root ? root.getAttribute("data-qr") || "" : "";
  const currentCode = root ? root.getAttribute("data-code") || "" : "";
  const response = await fetch("${base}/status", { headers: { accept: "application/json" } });
  if (!response.ok) {
    if (status) status.textContent = "Could not refresh status. This page will try again.";
    window.setTimeout(poll, 3000);
    return;
  }
  const data = await response.json();
  if (data.linked || data.linkPhase === "error") {
    location.reload();
    return;
  }
  const nextQr = data.qr || "";
  const nextCode = data.pairingCode || "";
  if (nextQr !== currentQr || nextCode !== currentCode) {
    if (nextQr || nextCode) location.reload();
  }
  window.setTimeout(poll, 2000);
}
poll();
</script>`;
}
