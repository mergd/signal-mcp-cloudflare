import { safeError } from "./errors";
import { registeredAccounts } from "./login";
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
    ctx.waitUntil(receiveAll(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<Env>;

async function receiveAll(env: Env, now: number): Promise<void> {
  let accounts: string[];
  try {
    accounts = await registeredAccounts(env);
  } catch (error) {
    console.log(JSON.stringify({ event: "cron_accounts_failed", message: safeError(error) }));
    return;
  }
  await Promise.allSettled(
    accounts.flatMap((account) => [
      env.SIGNAL_ACCOUNT.getByName(account)
        .receiveIfDue(now)
        .then((result) => {
          if (result.skipped && result.reason === "not_linked") return;
          console.log(
            JSON.stringify({ event: "cron_receive", service: "signal", account, skipped: result.skipped, reason: result.reason, ingested: result.ingested }),
          );
        })
        .catch((error: unknown) => {
          console.log(JSON.stringify({ event: "cron_receive_failed", service: "signal", account, message: safeError(error) }));
        }),
      env.WHATSAPP_ACCOUNT.getByName(account)
        .receiveIfDue(now)
        .then((result) => {
          if (result.skipped && result.reason === "not_linked") return;
          console.log(
            JSON.stringify({
              event: "cron_receive",
              service: "whatsapp",
              account,
              skipped: result.skipped,
              reason: result.reason,
              ingested: result.ingested,
              historyTruncated: result.historyTruncated,
            }),
          );
        })
        .catch((error: unknown) => {
          console.log(JSON.stringify({ event: "cron_receive_failed", service: "whatsapp", account, message: safeError(error) }));
        }),
    ]),
  );
}
