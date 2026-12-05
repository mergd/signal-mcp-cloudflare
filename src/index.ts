import { ACCOUNT_NAME } from "./config";
import { safeError } from "./errors";
import { oauthProvider } from "./oauth";
import { SignalAccount } from "./signal/signal-account";
import { WhatsAppAccount } from "./whatsapp/whatsapp-account";

export { SignalAccount };
export { WhatsAppAccount };

export default {
  async fetch(request, env, ctx) {
    try {
      return await oauthProvider(env).fetch(request, env, ctx);
    } catch (error) {
      return new Response(safeError(error), {
        status: 500,
        headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
      });
    }
  },
  scheduled(controller, env, ctx) {
    const now = controller.scheduledTime;
    const signal = env.SIGNAL_ACCOUNT.getByName(ACCOUNT_NAME);
    const whatsapp = env.WHATSAPP_ACCOUNT.getByName(ACCOUNT_NAME);
    ctx.waitUntil(
      signal
        .receiveIfDue(now)
        .then((result) => {
          console.log(
            JSON.stringify({
              event: "cron_receive",
              service: "signal",
              skipped: result.skipped,
              reason: result.reason,
              ingested: result.ingested,
            }),
          );
        })
        .catch((error: unknown) => {
          console.log(JSON.stringify({ event: "cron_receive_failed", service: "signal", message: safeError(error) }));
        }),
    );
    ctx.waitUntil(
      whatsapp
        .receiveIfDue(now)
        .then((result) => {
          console.log(
            JSON.stringify({
              event: "cron_receive",
              service: "whatsapp",
              skipped: result.skipped,
              reason: result.reason,
              ingested: result.ingested,
              historyTruncated: result.historyTruncated,
            }),
          );
        })
        .catch((error: unknown) => {
          console.log(JSON.stringify({ event: "cron_receive_failed", service: "whatsapp", message: safeError(error) }));
        }),
    );
  },
} satisfies ExportedHandler<Env>;
