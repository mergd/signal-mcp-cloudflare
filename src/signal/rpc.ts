const NO_ACCOUNT = new Set(["listAccounts", "startLink", "finishLink", "version", "register"]);

export function rpcParams(
  method: string,
  params: Record<string, unknown>,
  account: string | null,
): Record<string, unknown> {
  if (!account || NO_ACCOUNT.has(method) || Object.prototype.hasOwnProperty.call(params, "account")) {
    return params;
  }
  return { account, ...params };
}

export interface SendRequest {
  recipient?: string;
  groupId?: string;
  message: string;
}

export function sendParams(input: SendRequest): Record<string, unknown> {
  if (input.groupId) return { groupId: input.groupId, message: input.message };
  return { recipient: [input.recipient], message: input.message };
}

export function parseSendInput(input: {
  recipient?: string;
  groupId?: string;
  message?: string;
}): SendRequest {
  const recipient = input.recipient?.trim();
  const groupId = input.groupId?.trim();
  const message = input.message?.trim() ?? "";
  if (Boolean(recipient) === Boolean(groupId)) {
    throw new Error("Provide exactly one of recipient or groupId");
  }
  if (!message) throw new Error("Message is empty");
  if (message.length > 4000) throw new Error("Message is longer than 4000 characters");
  if (recipient && recipient.length > 128) throw new Error("Recipient is too long");
  if (groupId && groupId.length > 256) throw new Error("Group id is too long");
  if (recipient) return { recipient, message };
  return { groupId: groupId ?? "", message };
}

export function toFtsQuery(input: string): string | null {
  const words = input
    .replace(/["'*():^{}\\]/g, " ")
    .split(/\s+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 0)
    .slice(0, 12);
  if (words.length === 0) return null;
  return words.map((word) => `"${word.replaceAll('"', "")}"`).join(" AND ");
}
