import { escapeHtml } from "../util";

export function page(title: string, body: string, refreshSeconds?: number): string {
  const refresh = refreshSeconds
    ? `<meta http-equiv="refresh" content="${refreshSeconds}">`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  ${refresh}
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background:
        radial-gradient(900px 420px at 10% -10%, rgba(230, 161, 92, 0.16), transparent 55%),
        #14110e;
      color: #f4efe6;
      font: 16px/1.5 ui-sans-serif, "Avenir Next", "Segoe UI", sans-serif;
    }
    main {
      width: min(440px, calc(100% - 32px));
      padding: 28px 24px 24px;
      border: 1px solid rgba(244, 239, 230, 0.12);
      border-radius: 22px;
      background: rgba(28, 24, 20, 0.92);
      box-shadow: 0 24px 80px rgba(0, 0, 0, 0.35);
    }
    .mark {
      margin: 0 0 18px;
      color: #e6a15c;
      font-size: 12px;
      letter-spacing: 0.16em;
      text-transform: uppercase;
    }
    h1 { margin: 0 0 8px; font-size: 28px; font-weight: 620; letter-spacing: -0.04em; }
    p { margin: 0 0 14px; color: #d9d0c4; }
    form { display: grid; gap: 12px; }
    label { display: grid; gap: 6px; font-size: 13px; color: #b7aea2; }
    input, button {
      font: inherit;
      border-radius: 12px;
      border: 1px solid rgba(244, 239, 230, 0.16);
    }
    input {
      padding: 12px 12px;
      background: #0e0c0a;
      color: inherit;
    }
    button, .button {
      padding: 12px 14px;
      background: #e6a15c;
      color: #1b120b;
      font-weight: 650;
      text-decoration: none;
      text-align: center;
      cursor: pointer;
    }
    .ghost { background: transparent; color: #f4efe6; }
    .warn {
      padding: 10px 12px;
      border-radius: 12px;
      background: rgba(230, 161, 92, 0.1);
      color: #f0d3ae;
    }
    .qr { display: grid; place-items: center; margin: 8px 0 16px; }
    .qr svg { width: min(280px, 100%); height: auto; border-radius: 16px; }
    code, .uri {
      display: block;
      overflow-wrap: anywhere;
      font-family: ui-monospace, "SFMono-Regular", Menlo, monospace;
      font-size: 12px;
      color: #f4efe6;
    }
    .row { display: flex; gap: 8px; }
    .row > * { flex: 1; }
  </style>
</head>
<body>
  <main>
    <p class="mark">Signal MCP</p>
    ${body}
  </main>
</body>
</html>`;
}

export function html(body: string, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  if (!headers.has("content-security-policy")) {
    headers.set(
      "content-security-policy",
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
  }
  return new Response(body, { ...init, headers });
}
