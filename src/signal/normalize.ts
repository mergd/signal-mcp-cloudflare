import { MESSAGE_STORE_CHARS } from "./config";
import { firstString, isRecord, stringOrNull } from "../records";

export type ConversationKind = "direct" | "group";

export interface IncomingMessage {
  dedupeKey: string;
  conversationId: string;
  conversationKind: ConversationKind;
  peer: string;
  sender: string | null;
  senderName: string | null;
  timestamp: number;
  direction: "in" | "out";
  body: string | null;
  attachmentCount: number;
  expiresAt: number | null;
  viewOnce: boolean;
}

export type EnvelopeEffect =
  | { kind: "message"; message: IncomingMessage }
  | { kind: "remote_delete"; conversationId: string; timestamp: number }
  | { kind: "ignore" };

export function interpretEnvelope(input: unknown): EnvelopeEffect {
  const found = unwrap(input, 0);
  if (!found) return { kind: "ignore" };
  const envelope = found.envelope;
  if (isRecord(envelope.storyMessage)) return { kind: "ignore" };
  const account = found.account ?? stringOrNull(envelope.account);
  if (isRecord(envelope.dataMessage)) return fromData(envelope, envelope.dataMessage, account);
  if (isRecord(envelope.syncMessage)) return fromSync(envelope, envelope.syncMessage, account);
  return { kind: "ignore" };
}

export function toFtsQuery(input: string): string | null {
  const tokens = input.match(/[\p{L}\p{N}]{2,64}/gu);
  if (!tokens || tokens.length === 0) return null;
  return tokens
    .slice(0, 8)
    .map((token) => `"${token}"*`)
    .join(" AND ");
}

export function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

export function groupReceipts(
  rows: { sender: string; timestamp: number }[],
): { recipient: string; timestamps: number[] }[] {
  const bySender = new Map<string, number[]>();
  for (const row of rows) {
    const list = bySender.get(row.sender) ?? [];
    list.push(row.timestamp);
    bySender.set(row.sender, list);
  }
  const batches: { recipient: string; timestamps: number[] }[] = [];
  for (const [recipient, timestamps] of bySender) {
    for (let offset = 0; offset < timestamps.length; offset += 50) {
      batches.push({ recipient, timestamps: timestamps.slice(offset, offset + 50) });
    }
  }
  return batches;
}

function fromData(
  envelope: Record<string, unknown>,
  data: Record<string, unknown>,
  account: string | null,
): EnvelopeEffect {
  const deletedAt = remoteDeleteTimestamp(data);
  if (deletedAt !== null) {
    const peer = incomingPeer(envelope, data);
    if (!peer) return { kind: "ignore" };
    return { kind: "remote_delete", conversationId: conversationId(peer), timestamp: deletedAt };
  }
  if (isRecord(data.reaction) && typeof data.message !== "string") return { kind: "ignore" };
  return fromContent(envelope, data, "in", account);
}

function fromSync(
  envelope: Record<string, unknown>,
  sync: Record<string, unknown>,
  account: string | null,
): EnvelopeEffect {
  if (!isRecord(sync.sentMessage)) return { kind: "ignore" };
  return fromContent(envelope, sync.sentMessage, "out", account);
}

function fromContent(
  envelope: Record<string, unknown>,
  message: Record<string, unknown>,
  direction: "in" | "out",
  account: string | null,
): EnvelopeEffect {
  const timestamp = messageTimestamp(message, envelope);
  if (timestamp === null) return { kind: "ignore" };
  const peer = direction === "in" ? incomingPeer(envelope, message) : outgoingPeer(envelope, message, account);
  if (!peer) return { kind: "ignore" };
  const viewOnce = message.viewOnce === true;
  const attachmentCount = Array.isArray(message.attachments) ? message.attachments.length : 0;
  const body = messageBody(message, viewOnce);
  if (!viewOnce && body === null && attachmentCount === 0) return { kind: "ignore" };
  const sender =
    direction === "in"
      ? firstString(envelope.sourceUuid, envelope.sourceNumber, envelope.source)
      : account ?? firstString(envelope.sourceUuid, envelope.sourceNumber, envelope.source);
  const device = typeof envelope.sourceDevice === "number" ? String(envelope.sourceDevice) : "0";
  const id = conversationId(peer);
  return {
    kind: "message",
    message: {
      dedupeKey: [account ?? "", direction, String(timestamp), sender ?? "", device, id].join("|"),
      conversationId: id,
      conversationKind: peer.kind,
      peer: peer.peer,
      sender,
      senderName: stringOrNull(envelope.sourceName),
      timestamp,
      direction,
      body,
      attachmentCount,
      expiresAt: expiresAtOf(message, timestamp),
      viewOnce,
    },
  };
}

function incomingPeer(
  envelope: Record<string, unknown>,
  message: Record<string, unknown>,
): { kind: ConversationKind; peer: string } | null {
  const groupId = groupIdOf(message);
  if (groupId) return { kind: "group", peer: groupId };
  const direct = firstString(envelope.sourceUuid, envelope.sourceNumber, envelope.source);
  if (!direct) return null;
  return { kind: "direct", peer: direct };
}

function outgoingPeer(
  envelope: Record<string, unknown>,
  sent: Record<string, unknown>,
  account: string | null,
): { kind: ConversationKind; peer: string } | null {
  const groupId = groupIdOf(sent);
  if (groupId) return { kind: "group", peer: groupId };
  const direct = firstString(sent.destinationUuid, sent.destinationNumber, sent.destination, account);
  if (!direct) return null;
  return { kind: "direct", peer: direct };
}

function conversationId(peer: { kind: ConversationKind; peer: string }): string {
  return `${peer.kind}:${peer.peer}`;
}

function groupIdOf(message: Record<string, unknown>): string | null {
  if (!isRecord(message.groupInfo)) return null;
  return stringOrNull(message.groupInfo.groupId) ?? stringOrNull(message.groupInfo.id);
}

function messageTimestamp(message: Record<string, unknown>, envelope: Record<string, unknown>): number | null {
  const candidate = message.timestamp ?? envelope.timestamp;
  return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : null;
}

function messageBody(message: Record<string, unknown>, viewOnce: boolean): string | null {
  if (viewOnce) return null;
  if (typeof message.message !== "string") return null;
  const text = message.message.length > MESSAGE_STORE_CHARS ? message.message.slice(0, MESSAGE_STORE_CHARS) : message.message;
  return text.length > 0 ? text : null;
}

function expiresAtOf(message: Record<string, unknown>, timestamp: number): number | null {
  const seconds = message.expiresInSeconds;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  return timestamp + Math.floor(seconds * 1000);
}

function remoteDeleteTimestamp(message: Record<string, unknown>): number | null {
  if (!isRecord(message.remoteDelete)) return null;
  const timestamp = message.remoteDelete.timestamp;
  return typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : null;
}

function unwrap(input: unknown, depth: number): { envelope: Record<string, unknown>; account: string | null } | null {
  if (depth > 4 || !isRecord(input)) return null;
  if (isRecord(input.envelope)) {
    return { envelope: input.envelope, account: stringOrNull(input.account) };
  }
  if ("params" in input) {
    const inner = unwrap(input.params, depth + 1);
    if (inner) return inner;
  }
  if ("result" in input) return unwrap(input.result, depth + 1);
  return null;
}
