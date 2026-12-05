import { WhatsAppFailure } from "../errors";

export function toJid(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new WhatsAppFailure("A chat or phone number is required.");
  if (trimmed.includes("@")) {
    if (trimmed.endsWith("@broadcast") || trimmed === "status@broadcast") {
      throw new WhatsAppFailure("Broadcast and status chats are not supported.");
    }
    return trimmed;
  }
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) {
    throw new WhatsAppFailure("Use a full international number, or a WhatsApp id that already contains @.");
  }
  return `${digits}@s.whatsapp.net`;
}

export function phoneOf(jid: string | null): string | null {
  if (!jid?.endsWith("@s.whatsapp.net")) return null;
  const digits = jid.slice(0, jid.indexOf("@")).replace(/\D/g, "");
  return digits || null;
}

export function chatKind(jid: string): "direct" | "group" {
  return jid.endsWith("@g.us") ? "group" : "direct";
}

export function usableJid(jid: string | null | undefined): string | null {
  if (!jid || !jid.includes("@")) return null;
  if (jid === "status@broadcast" || jid.endsWith("@broadcast")) return null;
  return jid;
}
