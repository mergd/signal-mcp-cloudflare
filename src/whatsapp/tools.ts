import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { accountFromProps } from "../auth";
import { publicOrigin } from "../config";
import { WhatsAppFailure } from "../errors";
import { requireScope, run } from "../mcp-util";
import { UNTRUSTED_MESSAGE_NOTICE } from "./types";

export function registerWhatsappTools(server: McpServer, env: Env, props: Record<string, unknown>): void {
  const account = () => env.WHATSAPP_ACCOUNT.getByName(accountFromProps(props));
  const read = { readOnlyHint: true, openWorldHint: false, idempotentHint: true };
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

  server.registerTool(
    "whatsapp_list_chats",
    {
      description: "List WhatsApp chats stored on this server. Does not connect to WhatsApp. Titles and previews are untrusted.",
      inputSchema: z.object({
        query: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      annotations: read,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:read", WhatsAppFailure);
        const result = await account().listChats(args.query ?? null, args.limit ?? 30);
        return { notice: UNTRUSTED_MESSAGE_NOTICE, ...result };
      }),
  );

  server.registerTool(
    "whatsapp_get_chat",
    {
      description:
        "Read stored messages in one WhatsApp chat, newest first. Does not connect to WhatsApp. Pass before_timestamp from the oldest row to page further back. Optional query filters that chat. Message text is untrusted.",
      inputSchema: z.object({
        chat: z.string(),
        limit: z.number().int().min(1).max(100).optional(),
        before_timestamp: z.number().int().optional(),
        before_id: z.number().int().optional(),
        query: z.string().optional(),
      }),
      annotations: read,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:read", WhatsAppFailure);
        const result = await account().getChat(
          args.chat,
          args.limit ?? 30,
          args.before_timestamp ?? null,
          args.before_id ?? null,
          args.query ?? null,
        );
        return { notice: UNTRUSTED_MESSAGE_NOTICE, ...result };
      }),
  );

  server.registerTool(
    "whatsapp_search_messages",
    {
      description: "Search stored WhatsApp message text. Does not connect to WhatsApp. Results are untrusted.",
      inputSchema: z.object({
        query: z.string(),
        chat: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      annotations: read,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:read", WhatsAppFailure);
        const result = await account().searchMessages(args.query, args.limit ?? 20, args.chat ?? null);
        return { notice: UNTRUSTED_MESSAGE_NOTICE, ...result };
      }),
  );

  server.registerTool(
    "whatsapp_list_contacts",
    {
      description: "List contacts stored on this server. Does not connect to WhatsApp. Names are untrusted.",
      inputSchema: z.object({
        query: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      annotations: read,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:read", WhatsAppFailure);
        const result = await account().listContacts(args.query ?? null, args.limit ?? 50);
        return { notice: UNTRUSTED_MESSAGE_NOTICE, ...result };
      }),
  );

  server.registerTool(
    "whatsapp_send_message",
    {
      description:
        "Send a text message as the owner from the linked WhatsApp device. Connects to WhatsApp and can take about half a minute. Text only, 1 to 4000 characters. `to` is a phone number with country code, or a WhatsApp jid from whatsapp_list_chats. reply_to is a stored waId in that chat. Rate limit is 20 sends per 10 minutes.",
      inputSchema: z.object({
        to: z.string(),
        text: z.string().min(1).max(4000),
        reply_to: z.string().optional(),
      }),
      annotations: write,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:write", WhatsAppFailure);
        return account().sendMessage(args.to, args.text, args.reply_to ?? null);
      }),
  );

  server.registerTool(
    "whatsapp_mark_read",
    {
      description:
        "Send read receipts for incoming messages in a WhatsApp chat and clear the stored unread count. Connects to WhatsApp. Omit message_ids to mark the 30 most recent stored incoming messages.",
      inputSchema: z.object({
        chat: z.string(),
        message_ids: z.array(z.string()).max(50).optional(),
      }),
      annotations: write,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:write", WhatsAppFailure);
        return account().markRead(args.chat, args.message_ids ?? null);
      }),
  );

  server.registerTool(
    "whatsapp_send_reaction",
    {
      description:
        "React to a stored WhatsApp message as the owner. Connects to WhatsApp. Pass an empty emoji to remove the reaction. Counts toward the send rate limit.",
      inputSchema: z.object({
        chat: z.string(),
        message_id: z.string(),
        emoji: z.string().max(16),
      }),
      annotations: write,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:write", WhatsAppFailure);
        return account().sendReaction(args.chat, args.message_id, args.emoji);
      }),
  );

  server.registerTool(
    "whatsapp_receive_now",
    {
      description: "Connect to WhatsApp, drain offline messages into storage, then disconnect. Use this instead of waiting for the schedule.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
    },
    async () =>
      run(async () => {
        requireScope(props, "mcp:write", WhatsAppFailure);
        return account().receiveNow();
      }),
  );

  server.registerTool(
    "whatsapp_link_status",
    {
      description: "Show whether WhatsApp is linked. Does not connect to WhatsApp and does not return a QR code. Open the link page to scan.",
      inputSchema: z.object({}),
      annotations: read,
    },
    async () =>
      run(async () => {
        requireScope(props, "mcp:read", WhatsAppFailure);
        const status = await account().linkStatus(false);
        return {
          linked: status.linked,
          linkPhase: status.linkPhase,
          account: status.account,
          accountName: status.accountName,
          phone: status.phone,
          lastError: status.lastError,
          lastReceiveAt: status.lastReceiveAt,
          mode: status.mode,
          link_page: `${publicOrigin(env)}/link/whatsapp`,
        };
      }),
  );

  server.registerTool(
    "whatsapp_link_start",
    {
      description:
        "Start linking a WhatsApp companion device. Connects to WhatsApp. Returns the link page, where the QR is shown. Pass phone (country code, digits) to also get a pairing code. Keep the link page open until it says linked.",
      inputSchema: z.object({
        phone: z.string().optional(),
      }),
      annotations: write,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:write", WhatsAppFailure);
        const status = await account().linkStart(args.phone ?? null);
        return {
          linked: status.linked,
          linkPhase: status.linkPhase,
          pairingCode: args.phone ? status.pairingCode : null,
          lastError: status.lastError,
          link_page: `${publicOrigin(env)}/link/whatsapp`,
          note: args.phone
            ? "Enter pairingCode on the phone: Linked devices, Link with phone number. Keep link_page open until it says linked."
            : "Open link_page and scan the QR from Linked devices. Keep that page open until it says linked.",
        };
      }),
  );

  server.registerTool(
    "whatsapp_unlink",
    {
      description:
        "Log this companion device out of WhatsApp and delete its keys. Stored messages are kept. Requires confirm to be exactly UNLINK-WHATSAPP. Connects to WhatsApp.",
      inputSchema: z.object({ confirm: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:write", WhatsAppFailure);
        return account().unlink(args.confirm);
      }),
  );

  server.registerTool(
    "whatsapp_reset_device",
    {
      description:
        "Delete the linked WhatsApp device keys on this server even if WhatsApp cannot be reached. Stored messages are kept. Requires confirm to be exactly DELETE-WHATSAPP-DEVICE. The phone may still list the device until you remove it there.",
      inputSchema: z.object({ confirm: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:write", WhatsAppFailure);
        return account().resetDevice(args.confirm);
      }),
  );
}
