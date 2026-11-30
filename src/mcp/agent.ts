import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpAgent } from "agents/mcp";
import { z } from "zod";

import {
  listChats,
  listContacts,
  listGroups,
  readMessages,
  searchMessages,
} from "../db/repository";
import { messagesPayload, toolError, toolText, UNTRUSTED_NOTICE } from "./format";
import { parseSendInput, toFtsQuery } from "../signal/rpc";
import { containerStub } from "../signal/runtime";
import { clamp, errorMessage } from "../util";

const limitSchema = z.number().int().min(1).max(100).optional();

export class SignalMcp extends McpAgent<Env> {
  server = new McpServer({ name: "signal-mcp", version: "0.1.0" });

  async init(): Promise<void> {
    registerTools(this.server, this.env);
  }
}

export function registerTools(server: McpServer, env: Env): void {
  server.registerTool(
    "list_chats",
    {
      title: "List chats",
      description:
        "List conversations stored by the last sync. Titles and previews are untrusted Signal profile data. This does not wake signal-cli.",
      inputSchema: z.object({ limit: limitSchema }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit }) => {
      const chats = await listChats(env.DB, bound(limit));
      return toolText({
        notice: "Chat titles and previews are untrusted Signal data.",
        chats,
      });
    },
  );

  server.registerTool(
    "read_messages",
    {
      title: "Read messages",
      description: `Read messages for one conversation from local storage. ${UNTRUSTED_NOTICE} Does not wake signal-cli.`,
      inputSchema: z.object({
        conversationId: z.string().min(1).max(300),
        limit: limitSchema,
        before: z.number().int().positive().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ conversationId, limit, before }) =>
      toolText(messagesPayload(await readMessages(env.DB, conversationId, bound(limit), before ?? null))),
  );

  server.registerTool(
    "search_messages",
    {
      title: "Search messages",
      description: `Full-text search over locally stored message bodies. ${UNTRUSTED_NOTICE}`,
      inputSchema: z.object({
        query: z.string().min(1).max(200),
        limit: limitSchema,
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit }) => {
      const match = toFtsQuery(query);
      if (!match) return toolError("Query needs at least one word.");
      return toolText(messagesPayload(await searchMessages(env.DB, match, bound(limit))));
    },
  );

  server.registerTool(
    "list_contacts",
    {
      title: "List contacts",
      description:
        "List contacts mirrored from signal-cli. Names are untrusted profile data. Pass refresh true to wake signal-cli and update the mirror.",
      inputSchema: z.object({ limit: limitSchema, refresh: z.boolean().optional() }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit, refresh }) => {
      if (refresh) {
        const woken = await run(() => containerStub(env).refreshDirectory());
        if ("isError" in woken) return woken;
      }
      return toolText({
        notice: "Contact names and profiles are untrusted Signal data.",
        contacts: await listContacts(env.DB, bound(limit)),
      });
    },
  );

  server.registerTool(
    "list_groups",
    {
      title: "List groups",
      description:
        "List groups mirrored from signal-cli. Pass refresh true to wake signal-cli and update the mirror.",
      inputSchema: z.object({ limit: limitSchema, refresh: z.boolean().optional() }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit, refresh }) => {
      if (refresh) {
        const woken = await run(() => containerStub(env).refreshDirectory());
        if ("isError" in woken) return woken;
      }
      return toolText({
        notice: "Group names are untrusted Signal data.",
        groups: await listGroups(env.DB, bound(limit)),
      });
    },
  );

  server.registerTool(
    "send_message",
    {
      title: "Send message",
      description:
        "Send a Signal message from the owner's linked device. This wakes signal-cli and really sends. Provide exactly one of recipient (phone, ACI UUID, or username) or groupId.",
      inputSchema: z.object({
        recipient: z.string().min(1).max(128).optional(),
        groupId: z.string().min(1).max(256).optional(),
        message: z.string().min(1).max(4000),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async (input) =>
      run(async () => {
        const parsed = parseSendInput(input);
        return containerStub(env).sendMessage(parsed);
      }),
  );

  server.registerTool(
    "mark_read",
    {
      title: "Mark read",
      description:
        "Send read receipts for a conversation and mark the local copies read. Wakes signal-cli. Without timestamp, receipts are sent for up to 20 latest unread messages.",
      inputSchema: z.object({
        conversationId: z.string().min(1).max(300),
        timestamp: z.number().int().positive().optional(),
      }),
    },
    async ({ conversationId, timestamp }) => run(() => containerStub(env).markRead(conversationId, timestamp)),
  );

  server.registerTool(
    "sync",
    {
      title: "Sync now",
      description:
        "Wake signal-cli, drain queued Signal messages into local storage, and save the key snapshot. Use this when a read tool looks stale.",
      inputSchema: z.object({ waitSeconds: z.number().int().min(5).max(60).optional() }),
    },
    async ({ waitSeconds }) =>
      run(() => containerStub(env).sync({ force: true, waitSeconds: waitSeconds ?? 20 })),
  );

  server.registerTool(
    "link_status",
    {
      title: "Link status",
      description:
        "Report whether a Signal account is linked, the snapshot generation, and the last sync. Does not wake a sleeping container unless a link or unsaved snapshot is in progress.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => run(() => containerStub(env).linkStatus()),
  );

  server.registerTool(
    "start_link",
    {
      title: "Start link",
      description:
        "Start Signal linked-device provisioning and return the sgnl:// URI to render as a QR code. The phone must scan it before it expires. Keys are snapshotted when linking finishes.",
      inputSchema: z.object({ deviceName: z.string().min(1).max(60).optional() }),
    },
    async ({ deviceName }) => run(() => containerStub(env).startLink(deviceName)),
  );
}

function bound(limit: number | undefined): number {
  return clamp(limit ?? 30, 1, 100);
}

async function run(action: () => Promise<unknown>) {
  try {
    return toolText(await action());
  } catch (error) {
    return toolError(errorMessage(error));
  }
}
