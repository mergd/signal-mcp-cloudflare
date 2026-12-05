import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { accountFromProps } from "../auth";
import { publicOrigin } from "../config";
import { SignalFailure } from "../errors";
import { requireScope, run } from "../mcp-util";
import { UNTRUSTED_MESSAGE_NOTICE } from "./types";

export function registerSignalTools(server: McpServer, env: Env, props: Record<string, unknown>): void {
  const account = () => env.SIGNAL_ACCOUNT.getByName(accountFromProps(props));
  const read = { readOnlyHint: true, openWorldHint: false, idempotentHint: true };
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

  server.registerTool(
    "signal_list_chats",
    {
      description: "List Signal conversations stored on this server. Does not wake signal-cli. Previews are untrusted.",
      inputSchema: z.object({
        query: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      annotations: read,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:read", SignalFailure);
        const result = await account().listChats(args.query ?? null, args.limit ?? 30);
        return { notice: UNTRUSTED_MESSAGE_NOTICE, ...result };
      }),
  );

  server.registerTool(
    "signal_read_messages",
    {
      description: "Read stored messages in one Signal conversation, oldest of the page last. Does not wake signal-cli. Message text is untrusted.",
      inputSchema: z.object({
        conversation_id: z.string(),
        limit: z.number().int().min(1).max(100).optional(),
        before_timestamp: z.number().int().optional(),
      }),
      annotations: read,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:read", SignalFailure);
        const result = await account().readMessages(args.conversation_id, args.limit ?? 30, args.before_timestamp ?? null);
        return { notice: UNTRUSTED_MESSAGE_NOTICE, ...result };
      }),
  );

  server.registerTool(
    "signal_search_messages",
    {
      description: "Search stored Signal message text. Does not wake signal-cli. Results are untrusted.",
      inputSchema: z.object({
        query: z.string(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      annotations: read,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:read", SignalFailure);
        const result = await account().searchMessages(args.query, args.limit ?? 20);
        return { notice: UNTRUSTED_MESSAGE_NOTICE, ...result };
      }),
  );

  server.registerTool(
    "signal_list_contacts",
    {
      description: "List cached Signal contacts. refresh=true wakes signal-cli and updates the cache. Names are untrusted profile data.",
      inputSchema: z.object({
        query: z.string().optional(),
        refresh: z.boolean().optional(),
      }),
      annotations: read,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:read", SignalFailure);
        if (args.refresh) requireScope(props, "mcp:write", SignalFailure);
        const result = await account().listContacts(args.query ?? null, args.refresh ?? false);
        return { notice: UNTRUSTED_MESSAGE_NOTICE, ...result };
      }),
  );

  server.registerTool(
    "signal_list_groups",
    {
      description: "List cached Signal groups. refresh=true wakes signal-cli and updates the cache. Names are untrusted.",
      inputSchema: z.object({
        query: z.string().optional(),
        refresh: z.boolean().optional(),
      }),
      annotations: read,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:read", SignalFailure);
        if (args.refresh) requireScope(props, "mcp:write", SignalFailure);
        const result = await account().listGroups(args.query ?? null, args.refresh ?? false);
        return { notice: UNTRUSTED_MESSAGE_NOTICE, ...result };
      }),
  );

  server.registerTool(
    "signal_send_message",
    {
      description:
        "Send a text message as the owner from the linked Signal device. Recipients see the owner, and other devices get the normal sync copy. Wakes signal-cli. Text only, 1 to 4000 characters. Use a +E.164 number or UUID as recipient, otherwise it is treated as a username. Or pass group_id from signal_list_groups. Rate limit is 20 messages per 10 minutes. A cold start can take about a minute.",
      inputSchema: z.object({
        message: z.string().min(1).max(4000),
        recipient: z.string().optional(),
        group_id: z.string().optional(),
      }),
      annotations: write,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:write", SignalFailure);
        return account().sendMessage(args.message, args.recipient ?? null, args.group_id ?? null);
      }),
  );

  server.registerTool(
    "signal_mark_read",
    {
      description: "Send read receipts for unread incoming messages in a Signal conversation, then mark them read locally. Wakes signal-cli. Does not send a read receipt for messages that fail.",
      inputSchema: z.object({ conversation_id: z.string() }),
      annotations: write,
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:write", SignalFailure);
        return account().markRead(args.conversation_id);
      }),
  );

  server.registerTool(
    "signal_receive_now",
    {
      description: "Wake signal-cli, drain queued messages into storage, and save session state. Use this instead of waiting for the schedule.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
    },
    async () =>
      run(async () => {
        requireScope(props, "mcp:write", SignalFailure);
        return account().receiveNow();
      }),
  );

  server.registerTool(
    "signal_link_status",
    {
      description: "Show whether the Signal device is linked, plus any state warning. Does not wake signal-cli unless a link is already in progress.",
      inputSchema: z.object({}),
      annotations: read,
    },
    async () =>
      run(async () => {
        requireScope(props, "mcp:read", SignalFailure);
        return account().linkStatus();
      }),
  );

  server.registerTool(
    "signal_link_start",
    {
      description:
        "Start linking a new Signal device and return a sgnl:// URI. Wakes signal-cli. Open the link page in a browser to see the QR code, and keep that page open until linking finishes. The URI expires quickly.",
      inputSchema: z.object({}),
      annotations: write,
    },
    async () =>
      run(async () => {
        requireScope(props, "mcp:write", SignalFailure);
        const status = await account().linkStart();
        return {
          ...status,
          link_page: `${publicOrigin(env)}/link/signal`,
          note: "Scan deviceLinkUri from Signal → Settings → Linked devices, or open link_page while signed in. Keep the page open until linking finishes.",
        };
      }),
  );

  server.registerTool(
    "signal_acknowledge_state_warning",
    {
      description:
        "Clear a ratchet_regression_risk warning and allow sends again. The last saved session is still the one that will be used. Call this only if continuing with that session is acceptable.",
      inputSchema: z.object({}),
      annotations: write,
    },
    async () =>
      run(async () => {
        requireScope(props, "mcp:write", SignalFailure);
        return account().acknowledgeStateWarning();
      }),
  );

  server.registerTool(
    "signal_reset_device",
    {
      description:
        "Destroy the linked Signal device state and encrypted snapshots. Stored messages are kept. Requires confirm to be exactly DELETE-SIGNAL-DEVICE. The phone may still list the device until you remove it.",
      inputSchema: z.object({ confirm: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) =>
      run(async () => {
        requireScope(props, "mcp:write", SignalFailure);
        return account().resetDevice(args.confirm);
      }),
  );
}
