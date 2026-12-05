export class SignalFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignalFailure";
  }
}

export class WhatsAppFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WhatsAppFailure";
  }
}

export function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "request failed";
  return message
    .replace(/sgnl:\/\/\S+/gi, "[link uri]")
    .replace(/[A-Za-z0-9+/=_-]{48,}/g, "[redacted]")
    .slice(0, 500);
}
