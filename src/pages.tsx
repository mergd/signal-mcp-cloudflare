import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ArrowLeftIcon, ChatCircleDotsIcon, CheckCircleIcon, EnvelopeSimpleIcon, LinkIcon, ChatsCircleIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { WhatsApp } from "@fldr/ui/brands";
import { Badge } from "@fldr/ui/components/badge";
import { Banner } from "@fldr/ui/components/banner";
import { Button } from "@fldr/ui/components/button";
import { Input } from "@fldr/ui/components/input";
import { LayerCard } from "@fldr/ui/components/layer-card";
import { Text } from "@fldr/ui/components/text";
import { renderSVG } from "uqr";
import { APP_NAME } from "./config";
import type { LinkStatus as SignalLinkStatus } from "./signal/types";
import type { LinkStatus as WhatsAppLinkStatus } from "./whatsapp/types";

export const STYLESHEET_PATH = "/ui.css";

const PAGE_CSS = `
body { margin: 0; min-height: 100vh; background: var(--color-kumo-canvas, var(--color-kumo-base)); color: var(--text-color-kumo-default, inherit); }
.page { max-width: 34rem; margin: 0 auto; padding: 4.5rem 1.25rem 4rem; display: flex; flex-direction: column; gap: 1.25rem; }
.stack { display: flex; flex-direction: column; gap: 0.75rem; }
.row { display: flex; gap: 0.6rem; flex-wrap: wrap; align-items: center; }
.between { justify-content: space-between; }
.brand { display: flex; align-items: center; gap: 0.5rem; font-weight: 600; }
.qr { display: flex; justify-content: center; padding: 0.75rem; background: #fff; border-radius: 12px; }
.qr svg { width: 15rem; height: 15rem; }
.code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 1.6rem; letter-spacing: 0.18em; text-align: center; }
.uri { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.75rem; word-break: break-all; opacity: 0.7; }
a.plain { color: inherit; text-decoration: none; }
form { margin: 0; }
`;

const SIGNAL_POLL = `
async function poll() {
  const status = document.querySelector("#status");
  const response = await fetch(__STATUS_URL__, { headers: { accept: "application/json" } });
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
`;

const WHATSAPP_POLL = `
async function poll() {
  const root = document.querySelector("[data-poll]");
  const status = document.querySelector("#status");
  const currentQr = root ? root.getAttribute("data-qr") || "" : "";
  const currentCode = root ? root.getAttribute("data-code") || "" : "";
  const response = await fetch(__STATUS_URL__, { headers: { accept: "application/json" } });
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
`;

function page(title: string, children: ReactNode, head?: ReactNode): string {
  const html = renderToStaticMarkup(
    <html lang="en" data-theme="fldr">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>{title === APP_NAME ? APP_NAME : `${title} · ${APP_NAME}`}</title>
        <link rel="stylesheet" href={STYLESHEET_PATH} />
        <style dangerouslySetInnerHTML={{ __html: PAGE_CSS }} />
        {head}
      </head>
      <body>
        <main className="page isolate">
          <a className="plain brand" href="/">
            <ChatsCircleIcon size={20} weight="duotone" />
            <span>{APP_NAME}</span>
          </a>
          {children}
        </main>
      </body>
    </html>,
  );
  return `<!doctype html>${html}`;
}

function Heading({ title, subtitle }: { title: string; subtitle?: ReactNode }) {
  return (
    <div className="stack">
      <Text variant="heading" size="lg" as="h1">
        {title}
      </Text>
      {subtitle ? <Text variant="secondary">{subtitle}</Text> : null}
    </div>
  );
}

function Card({ header, children }: { header?: ReactNode; children: ReactNode }) {
  return (
    <LayerCard>
      {header ? <LayerCard.Secondary className="flex items-center justify-between">{header}</LayerCard.Secondary> : null}
      <LayerCard.Primary>
        <div className="stack">{children}</div>
      </LayerCard.Primary>
    </LayerCard>
  );
}

function ErrorBanner({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return <Banner variant="error" icon={<WarningCircleIcon size={18} />} description={message} />;
}

function Back() {
  return (
    <a className="plain" href="/link">
      <Button variant="ghost" size="sm" icon={<ArrowLeftIcon size={14} />} type="button">
        All services
      </Button>
    </a>
  );
}

function SignalMark() {
  return <ChatCircleDotsIcon size={20} weight="fill" color="#3a76f0" />;
}

function WhatsAppMark() {
  return <WhatsApp width={20} height={20} />;
}

function Qr({ value }: { value: string }) {
  const svg = renderSVG(value, { ecc: "M", border: 2, pixelSize: 6, whiteColor: "#ffffff", blackColor: "#111111" });
  if (!svg.startsWith("<svg") || /<script/i.test(svg)) throw new Error("QR renderer returned unexpected markup");
  return <div className="qr" dangerouslySetInnerHTML={{ __html: svg }} />;
}

function pollScript(source: string, base: string) {
  const script = source.replace("__STATUS_URL__", JSON.stringify(`${base}/status`).replaceAll("<", "\\u003c"));
  return <script dangerouslySetInnerHTML={{ __html: script }} />;
}

type State = "linked" | "pending" | "idle" | "unknown";

function StateBadge({ state }: { state: State }) {
  switch (state) {
    case "linked":
      return <Badge variant="success">Linked</Badge>;
    case "pending":
      return <Badge variant="warning">Linking</Badge>;
    case "idle":
      return <Badge variant="neutral">Not linked</Badge>;
    case "unknown":
      return <Badge variant="error">Unavailable</Badge>;
  }
}

export function renderHome(origin: string): string {
  return page(
    APP_NAME,
    <>
      <Heading
        title="Your Signal and WhatsApp, in any MCP client"
        subtitle="Sign in with your email, link either app as a companion device, then connect Claude, ChatGPT, or Cursor. It sleeps between uses and wakes on a schedule to keep both links alive."
      />
      <Card header={<Text variant="heading">MCP endpoint</Text>}>
        <span className="uri">{`${origin}/mcp`}</span>
        <Text variant="secondary" size="sm">
          Signal tools start with signal_, WhatsApp tools with whatsapp_.
        </Text>
      </Card>
      <div className="row">
        <a className="plain" href="/link">
          <Button variant="primary" icon={<LinkIcon size={16} />} type="button">
            Link your accounts
          </Button>
        </a>
      </div>
    </>,
  );
}

export function renderLinkHub(signal: SignalLinkStatus | null, whatsapp: WhatsAppLinkStatus | null, email: string): string {
  const signalState: State = signal ? (signal.linked ? "linked" : signal.linkPhase === "pending" ? "pending" : "idle") : "unknown";
  const whatsappState: State = whatsapp ? (whatsapp.linked ? "linked" : whatsapp.linkPhase === "pending" ? "pending" : "idle") : "unknown";
  const whatsappWho = whatsapp?.accountName || whatsapp?.phone || null;
  return page(
    "Your accounts",
    <>
      <Heading title="Your accounts" subtitle={<>Signed in as {email}. Each service links separately.</>} />
      <Card
        header={
          <>
            <span className="brand">
              <SignalMark /> Signal
            </span>
            <StateBadge state={signalState} />
          </>
        }
      >
        <Text variant="secondary">{signal?.linked && signal.account ? `Linked as ${signal.account}.` : "Link Signal as a companion device."}</Text>
        <div className="row">
          <a className="plain" href="/link/signal">
            <Button variant={signal?.linked ? "secondary" : "primary"} type="button">
              {signal?.linked ? "Manage" : "Link Signal"}
            </Button>
          </a>
        </div>
      </Card>
      <Card
        header={
          <>
            <span className="brand">
              <WhatsAppMark /> WhatsApp
            </span>
            <StateBadge state={whatsappState} />
          </>
        }
      >
        <Text variant="secondary">{whatsapp?.linked && whatsappWho ? `Linked as ${whatsappWho}.` : "Link WhatsApp as a companion device."}</Text>
        <div className="row">
          <a className="plain" href="/link/whatsapp">
            <Button variant={whatsapp?.linked ? "secondary" : "primary"} type="button">
              {whatsapp?.linked ? "Manage" : "Link WhatsApp"}
            </Button>
          </a>
        </div>
      </Card>
      <form method="post" action="/logout">
        <Button variant="ghost" size="sm" type="submit">
          Sign out
        </Button>
      </form>
    </>,
  );
}

export function renderLogin(error: string | null, next: string): string {
  return page(
    "Sign in",
    <>
      <Heading title="Sign in" subtitle="We'll email you a link. Your Signal and WhatsApp links belong to that email." />
      <ErrorBanner message={error} />
      <Card>
        <form method="post" action="/login" className="stack">
          <input type="hidden" name="next" value={next} />
          <Input label="Email" name="email" type="email" autoComplete="email" required placeholder="you@example.com" />
          <div className="row">
            <Button variant="primary" type="submit" icon={<EnvelopeSimpleIcon size={16} />}>
              Email me a sign-in link
            </Button>
          </div>
        </form>
      </Card>
    </>,
  );
}

export function renderCheckEmail(email: string): string {
  return page(
    "Check your email",
    <>
      <Heading title="Check your email" />
      <Card>
        <Text>If {email} is allowed to sign in, a link is on its way. It works once and expires in 15 minutes.</Text>
        <Text variant="secondary" size="sm">
          You can close this tab. The link takes you back where you left off.
        </Text>
      </Card>
    </>,
  );
}

export function renderVerify(token: string): string {
  return page(
    "Finish signing in",
    <>
      <Heading title="Finish signing in" subtitle="One more click. This stops email scanners from using your link." />
      <Card>
        <form method="post" action="/login/verify">
          <input type="hidden" name="token" value={token} />
          <Button variant="primary" type="submit">
            Sign in
          </Button>
        </form>
      </Card>
    </>,
  );
}

export function renderSignalLinkPage(status: SignalLinkStatus, base: string): string {
  const pending = status.linkPhase === "pending" && !status.linked;
  return page(
    "Link Signal",
    <>
      <Back />
      <Heading title="Link Signal" subtitle="On your phone: Signal, Settings, Linked devices, then scan this code. Keep this page open until it says linked." />
      <ErrorBanner message={status.stateWarning} />
      <ErrorBanner message={status.linked ? null : status.lastError} />
      <Card
        header={
          <>
            <span className="brand">
              <SignalMark /> Signal
            </span>
            <StateBadge state={status.linked ? "linked" : pending ? "pending" : "idle"} />
          </>
        }
      >
        {status.linked ? (
          <div className="row">
            <CheckCircleIcon size={20} weight="fill" />
            <Text>Linked{status.account ? ` as ${status.account}` : ""}. The schedule keeps the device from going idle.</Text>
          </div>
        ) : (
          <form method="post" action={`${base}/start`}>
            <Button variant={pending ? "secondary" : "primary"} type="submit">
              {pending ? "Start again" : "Start linking"}
            </Button>
          </form>
        )}
        {status.deviceLinkUri ? (
          <>
            <Qr value={status.deviceLinkUri} />
            <span className="uri">{status.deviceLinkUri}</span>
          </>
        ) : null}
        <Text variant="secondary" size="sm">
          <span id="status">{status.deviceLinkUri ? "Waiting for the scan." : status.linked ? "You can close this page." : "No code yet."}</span>
        </Text>
      </Card>
    </>,
    pending ? pollScript(SIGNAL_POLL, base) : null,
  );
}

export function renderWhatsappLinkPage(status: WhatsAppLinkStatus, base: string): string {
  const pending = status.linkPhase === "pending" && !status.linked;
  const who = status.accountName || status.phone || null;
  return page(
    "Link WhatsApp",
    <>
      <Back />
      <Heading
        title="Link WhatsApp"
        subtitle="On your phone: WhatsApp, Settings, Linked devices. This uses one of the four device slots. Keep this page open until it says linked."
      />
      <ErrorBanner message={status.linked ? null : status.lastError} />
      <div data-poll={pending ? "1" : "0"} data-qr={status.qr ?? ""} data-code={status.pairingCode ?? ""}>
        <Card
          header={
            <>
              <span className="brand">
                <WhatsAppMark /> WhatsApp
              </span>
              <StateBadge state={status.linked ? "linked" : pending ? "pending" : "idle"} />
            </>
          }
        >
          {status.linked ? (
            <div className="row">
              <CheckCircleIcon size={20} weight="fill" />
              <Text>Linked{who ? ` as ${who}` : ""}. The schedule checks in so WhatsApp keeps the device.</Text>
            </div>
          ) : pending ? (
            <Text variant="heading">Waiting for the phone</Text>
          ) : (
            <form method="post" action={`${base}/start`} className="stack">
              <Input
                label="Phone number (optional)"
                name="phone"
                inputMode="tel"
                autoComplete="tel"
                placeholder="Country code and number"
                description="Leave blank to scan a QR code. Fill it in to get a pairing code instead."
              />
              <div className="row">
                <Button variant="primary" type="submit">
                  Start linking
                </Button>
              </div>
            </form>
          )}
          {status.qr ? <Qr value={status.qr} /> : null}
          {status.pairingCode ? (
            <>
              <Text variant="secondary">Or choose Link with phone number on the phone and enter</Text>
              <div className="code">{status.pairingCode}</div>
            </>
          ) : null}
          <Text variant="secondary" size="sm">
            <span id="status">
              {status.qr ? "Scan this from Linked devices." : status.pairingCode ? "" : status.linked ? "You can close this page." : "No code yet."}
            </span>
          </Text>
        </Card>
      </div>
    </>,
    pending ? (
      <>
        <noscript>
          <meta httpEquiv="refresh" content="3" />
        </noscript>
        {pollScript(WHATSAPP_POLL, base)}
      </>
    ) : null,
  );
}

export function renderMessage(title: string, message: string): string {
  return page(
    title,
    <>
      <Heading title={title} />
      <Card>
        <Text>{message}</Text>
        <div className="row">
          <a className="plain" href="/link">
            <Button variant="secondary" type="button">
              Go to your accounts
            </Button>
          </a>
        </div>
      </Card>
    </>,
  );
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
  const scopes = view.scope.length > 0 ? view.scope : ["mcp:read"];
  return page(
    "Allow access",
    <>
      <Heading title={`Allow ${view.clientName}?`} subtitle={<>Signed in as {view.email}. This app will be able to read and, if granted, send your Signal and WhatsApp messages as you.</>} />
      {view.redirectIsLoopback ? (
        <Banner variant="alert" icon={<WarningCircleIcon size={18} />} description="The redirect goes to this computer. Any local app could be listening." />
      ) : null}
      <Card header={<Text variant="heading">{view.clientName}</Text>}>
        <Text variant="secondary" size="sm">
          {view.clientDomain ? `Verified domain: ${view.clientDomain}` : "This name was supplied by the app and is not verified."}
        </Text>
        <Text size="sm">Redirects to {view.redirectHost}</Text>
        <div className="row">
          {scopes.map((scope) => (
            <Badge key={scope} variant={scope === "mcp:write" ? "warning" : "neutral"}>
              {scope}
            </Badge>
          ))}
        </div>
        <form method="post" action={action}>
          <input type="hidden" name="stage" value="consent" />
          <input type="hidden" name="handle" value={view.handle} />
          <div className="row">
            <Button variant="primary" type="submit" name="decision" value="approve">
              Allow
            </Button>
            <Button variant="secondary" type="submit" name="decision" value="deny">
              Deny
            </Button>
          </div>
        </form>
      </Card>
    </>,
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
