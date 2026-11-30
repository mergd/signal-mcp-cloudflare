import { assertNever, sha256Hex } from "../util";

export type ConversationType = "dm" | "group";
export type Direction = "in" | "out";

export interface StoredMessage {
  id: string;
  conversationId: string;
  conversationType: ConversationType;
  sender: string | null;
  senderName: string | null;
  body: string | null;
  timestamp: number;
  direction: Direction;
  read: boolean;
  kind: string;
  quoteJson: string | null;
  attachmentsJson: string | null;
}

export interface ReadEffect {
  type: "read";
  sender: string;
  timestamp: number;
}

export type IngestEffect = { type: "message"; message: StoredMessage } | ReadEffect | { type: "ignore" };

interface UnknownRecord {
  [key: string]: unknown;
}

export async function effectsFromReceive(params: unknown): Promise<IngestEffect[]> {
  const record = asRecord(params);
  const envelope = asRecord(record?.envelope ?? record?.result ?? params);
  if (!envelope) return [{ type: "ignore" }];
  const sync = asRecord(envelope.syncMessage);
  if (sync) return effectsFromSync(envelope, sync);
  const data = asRecord(envelope.dataMessage);
  if (data) return [await messageFromData(envelope, data, "in")];
  if (envelope.callMessage) return [await systemMessage(envelope, "in", "call", null)];
  return [{ type: "ignore" }];
}

async function effectsFromSync(envelope: UnknownRecord, sync: UnknownRecord): Promise<IngestEffect[]> {
  const sent = asRecord(sync.sentMessage);
  if (sent) return [await messageFromData(envelope, sent, "out")];
  const reads = Array.isArray(sync.readMessages) ? sync.readMessages : [];
  const effects: IngestEffect[] = [];
  for (const item of reads) {
    const read = asRecord(item);
    const sender = stringField(read, "senderAci") ?? stringField(read, "sender") ?? stringField(read, "senderUuid");
    const timestamp = numberField(read, "timestamp");
    if (sender && timestamp) effects.push({ type: "read", sender, timestamp });
  }
  if (effects.length > 0) return effects;
  return [{ type: "ignore" }];
}

async function messageFromData(
  envelope: UnknownRecord,
  data: UnknownRecord,
  direction: Direction,
): Promise<IngestEffect> {
  const groupId = stringField(asRecord(data.groupInfo), "groupId");
  const sender = incomingSender(envelope, data, direction);
  const peer = direction === "out" ? outgoingPeer(data) : sender;
  const conversationType: ConversationType = groupId ? "group" : "dm";
  const conversationId = groupId ? `group:${groupId}` : `dm:${peer ?? "unknown"}`;
  const reaction = asRecord(data.reaction);
  const kind = reaction ? "reaction" : data.remoteDelete ? "remote-delete" : "text";
  const body = reaction ? stringField(reaction, "emoji") : stringField(data, "message");
  const timestamp = numberField(data, "timestamp") ?? numberField(envelope, "timestamp");
  if (!timestamp) return { type: "ignore" };
  const quote = asRecord(data.quote);
  const attachments = Array.isArray(data.attachments) ? data.attachments : [];
  const message: StoredMessage = {
    id: await messageId(conversationId, timestamp, direction, kind, body),
    conversationId,
    conversationType,
    sender,
    senderName: stringField(envelope, "sourceName"),
    body: body ?? null,
    timestamp,
    direction,
    read: direction === "out",
    kind,
    quoteJson: quote ? JSON.stringify(quote) : null,
    attachmentsJson: attachments.length > 0 ? JSON.stringify(attachmentMeta(attachments)) : null,
  };
  return { type: "message", message };
}

async function systemMessage(
  envelope: UnknownRecord,
  direction: Direction,
  kind: string,
  body: string | null,
): Promise<IngestEffect> {
  const sender = stringField(envelope, "sourceUuid") ?? stringField(envelope, "sourceNumber") ?? stringField(envelope, "source");
  const timestamp = numberField(envelope, "timestamp");
  if (!timestamp) return { type: "ignore" };
  const conversationId = `dm:${sender ?? "unknown"}`;
  return {
    type: "message",
    message: {
      id: await messageId(conversationId, timestamp, direction, kind, body),
      conversationId,
      conversationType: "dm",
      sender,
      senderName: stringField(envelope, "sourceName"),
      body,
      timestamp,
      direction,
      read: false,
      kind,
      quoteJson: null,
      attachmentsJson: null,
    },
  };
}

export function partitionEffects(effects: IngestEffect[]): {
  messages: StoredMessage[];
  reads: ReadEffect[];
} {
  const messages: StoredMessage[] = [];
  const reads: ReadEffect[] = [];
  for (const effect of effects) {
    switch (effect.type) {
      case "message":
        messages.push(effect.message);
        break;
      case "read":
        reads.push(effect);
        break;
      case "ignore":
        break;
      default:
        assertNever(effect);
    }
  }
  return { messages, reads };
}

function incomingSender(envelope: UnknownRecord, data: UnknownRecord, direction: Direction): string | null {
  if (direction === "out") {
    return stringField(data, "destinationUuid") ?? stringField(envelope, "sourceUuid");
  }
  return (
    stringField(envelope, "sourceUuid") ??
    stringField(envelope, "sourceNumber") ??
    stringField(envelope, "source")
  );
}

function outgoingPeer(data: UnknownRecord): string | null {
  return stringField(data, "destinationUuid") ?? stringField(data, "destinationNumber") ?? stringField(data, "destination");
}

function attachmentMeta(attachments: unknown[]): unknown[] {
  return attachments.map((item) => {
    const record = asRecord(item);
    if (!record) return { stored: false };
    return {
      stored: false,
      contentType: stringField(record, "contentType"),
      filename: stringField(record, "filename"),
      size: numberField(record, "size"),
      id: stringField(record, "id"),
    };
  });
}

async function messageId(
  conversationId: string,
  timestamp: number,
  direction: Direction,
  kind: string,
  body: string | null,
): Promise<string> {
  const hash = (await sha256Hex(new TextEncoder().encode(body ?? ""))).slice(0, 12);
  return `${conversationId}:${timestamp}:${direction}:${kind}:${hash}`;
}

function asRecord(value: unknown): UnknownRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as UnknownRecord;
}

function stringField(record: UnknownRecord | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberField(record: UnknownRecord | null, key: string): number | null {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
