import { ACCOUNT_NAME } from "./config";
import { safeError } from "./errors";
import { oauthProvider } from "./oauth";
import { SignalAccount } from "./signal-account";

export { SignalAccount };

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
    const account = env.SIGNAL_ACCOUNT.getByName(ACCOUNT_NAME);
    ctx.waitUntil(
      account.receiveIfDue(controller.scheduledTime).then(
        (result) => {
          console.log(
            JSON.stringify({
              event: "cron_receive",
              skipped: result.skipped,
              reason: result.reason,
              ingested: result.ingested,
            }),
          );
        },
        (error: unknown) => {
          console.log(JSON.stringify({ event: "cron_receive_failed", message: safeError(error) }));
        },
      ),
    );
  },
} satisfies ExportedHandler<Env>;
