export class SignalFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignalFailure";
  }
}

export function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "request failed";
  return message.replace(/sgnl:\/\/\S+/gi, "[link uri]").slice(0, 500);
}
