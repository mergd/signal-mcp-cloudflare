import { proto, type WAMessage } from "@whiskeysockets/baileys";
import { MESSAGE_STORE_CHARS } from "./config";
import { chatKind, usableJid } from "./jid";
import { asInt, unixSeconds } from "../time";

export interface StoredMessage {
  chatJid: string;
  waId: string;
  senderJid: string | null;
  senderName: string | null;
  timestamp: number;
  direction: "in" | "out";
  body: string | null;
  kind: string;
  quotedId: string | null;
  fromMe: boolean;
  participant: string | null;
  expiresAt: number | null;
  redactId: string | null;
}

export function summarize(message: WAMessage): StoredMessage | null {
  const remote = usableJid(message.key.remoteJid);
  const waId = message.key.id;
  if (!remote || !waId || !message.message) return null;
  const viewOnce = Boolean(
    message.message.viewOnceMessage || message.message.viewOnceMessageV2 || message.message.viewOnceMessageV2Extension,
  );
  const inner = unwrap(message.message);
  if (!inner) return null;
  const redactId = revokeTarget(inner);
  const fromMe = Boolean(message.key.fromMe);
  const participant = typeof message.key.participant === "string" ? message.key.participant : null;
  const extracted = redactId ? { body: null, kind: "revoked", quotedId: redactId } : viewOnce ? { body: null, kind: "view_once", quotedId: stanzaId(inner) } : extract(inner);
  if (!extracted) return null;
  const timestamp = unixSeconds(message.messageTimestamp);
  const expiresIn = expirationSeconds(message.message) ?? expirationSeconds(inner);
  return {
    chatJid: remote,
    waId,
    senderJid: fromMe ? null : participant ?? (chatKind(remote) === "direct" ? remote : null),
    senderName: cleanName(message.pushName),
    timestamp,
    direction: fromMe ? "out" : "in",
    body: cap(extracted.body),
    kind: extracted.kind,
    quotedId: extracted.quotedId,
    fromMe,
    participant,
    expiresAt: expiresIn ? timestamp + expiresIn : null,
    redactId,
  };
}

function unwrap(message: proto.IMessage): proto.IMessage | null {
  return (
    message.ephemeralMessage?.message ??
    message.viewOnceMessage?.message ??
    message.viewOnceMessageV2?.message ??
    message.viewOnceMessageV2Extension?.message ??
    message.documentWithCaptionMessage?.message ??
    message.editedMessage?.message ??
    message
  );
}

function revokeTarget(message: proto.IMessage): string | null {
  const protocol = message.protocolMessage;
  if (!protocol || protocol.type !== proto.Message.ProtocolMessage.Type.REVOKE) return null;
  return protocol.key?.id ?? null;
}

function extract(message: proto.IMessage): { body: string | null; kind: string; quotedId: string | null } | null {
  if (message.senderKeyDistributionMessage && !hasVisibleContent(message)) return null;
  if (message.protocolMessage && !hasVisibleContent(message)) return null;
  if (message.conversation) return { body: message.conversation, kind: "text", quotedId: null };
  if (message.extendedTextMessage?.text) {
    return { body: message.extendedTextMessage.text, kind: "text", quotedId: stanzaId(message) };
  }
  if (message.imageMessage) return { body: message.imageMessage.caption ?? null, kind: "image", quotedId: stanzaId(message) };
  if (message.videoMessage) return { body: message.videoMessage.caption ?? null, kind: "video", quotedId: stanzaId(message) };
  if (message.audioMessage) return { body: null, kind: message.audioMessage.ptt ? "voice" : "audio", quotedId: stanzaId(message) };
  if (message.documentMessage) {
    return {
      body: message.documentMessage.caption ?? message.documentMessage.fileName ?? null,
      kind: "document",
      quotedId: stanzaId(message),
    };
  }
  if (message.stickerMessage) return { body: null, kind: "sticker", quotedId: stanzaId(message) };
  if (message.contactMessage) return { body: message.contactMessage.displayName ?? null, kind: "contact", quotedId: null };
  if (message.locationMessage) {
    return { body: message.locationMessage.name ?? message.locationMessage.address ?? null, kind: "location", quotedId: null };
  }
  if (message.reactionMessage) {
    return { body: message.reactionMessage.text ?? null, kind: "reaction", quotedId: message.reactionMessage.key?.id ?? null };
  }
  if (message.pollCreationMessage?.name) return { body: message.pollCreationMessage.name, kind: "poll", quotedId: null };
  return null;
}

function hasVisibleContent(message: proto.IMessage): boolean {
  return Boolean(
    message.conversation ||
      message.extendedTextMessage ||
      message.imageMessage ||
      message.videoMessage ||
      message.audioMessage ||
      message.documentMessage ||
      message.stickerMessage ||
      message.reactionMessage,
  );
}

function stanzaId(message: proto.IMessage): string | null {
  return (
    message.extendedTextMessage?.contextInfo?.stanzaId ??
    message.imageMessage?.contextInfo?.stanzaId ??
    message.videoMessage?.contextInfo?.stanzaId ??
    message.documentMessage?.contextInfo?.stanzaId ??
    null
  );
}

function expirationSeconds(message: proto.IMessage): number | null {
  const values = [
    message.extendedTextMessage?.contextInfo?.expiration,
    message.imageMessage?.contextInfo?.expiration,
    message.videoMessage?.contextInfo?.expiration,
    message.documentMessage?.contextInfo?.expiration,
  ];
  for (const value of values) {
    const parsed = asInt(value);
    if (parsed && parsed > 0) return parsed;
  }
  return null;
}

function cap(body: string | null): string | null {
  if (body === null) return null;
  const trimmed = body.replace(/\u0000/g, "");
  if (!trimmed) return null;
  return trimmed.length > MESSAGE_STORE_CHARS ? trimmed.slice(0, MESSAGE_STORE_CHARS) : trimmed;
}

function cleanName(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.replace(/\u0000/g, "").trim();
  return trimmed ? trimmed.slice(0, 120) : null;
}

export function chatStamp(value: unknown): number {
  const parsed = asInt(value);
  if (parsed === null) return 0;
  return parsed > 10_000_000_000 ? Math.floor(parsed / 1000) : parsed;
}
