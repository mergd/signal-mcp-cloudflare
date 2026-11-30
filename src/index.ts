import { handleLink } from "./http/link";
import { SignalMcp } from "./mcp/agent";
import { oauthProvider } from "./oauth";
import { containerStub, SignalContainer } from "./signal/runtime";
import { errorMessage, logEvent } from "./util";

export { SignalContainer, SignalMcp };

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true });
    }
    if (url.pathname === "/link" || url.pathname.startsWith("/link/")) {
      return handleLink(request, env);
    }
    try {
      return await oauthProvider(request, env).fetch(request, env, ctx);
    } catch (error) {
      logEvent("request_failed", { message: errorMessage(error) });
      return Response.json({ error: errorMessage(error) }, { status: 500 });
    }
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(scheduledSync(env));
  },
} satisfies ExportedHandler<Env>;

async function scheduledSync(env: Env): Promise<void> {
  try {
    const result = await containerStub(env).sync({ force: false, waitSeconds: 20 });
    logEvent("cron_sync", { skipped: result.skipped, reason: result.reason, ingested: result.ingested });
  } catch (error) {
    logEvent("cron_sync_failed", { message: errorMessage(error) });
  }
}
