import { isRecord, stringOrNull } from "../records";

export interface ContactRow {
  recipient: string;
  number: string | null;
  uuid: string | null;
  username: string | null;
  name: string | null;
  profileName: string | null;
  blocked: boolean;
}

export interface GroupRow {
  groupId: string;
  name: string | null;
  description: string | null;
  memberCount: number;
}

export function contactsFromRpc(result: unknown): ContactRow[] {
  const rows = new Map<string, ContactRow>();
  for (const item of asList(result)) {
    if (!isRecord(item)) continue;
    const uuid = stringOrNull(item.uuid) ?? stringOrNull(item.aci);
    const number = stringOrNull(item.number);
    const username = stringOrNull(item.username);
    const recipient = uuid ?? number ?? username ?? stringOrNull(item.recipient);
    if (!recipient) continue;
    rows.set(recipient, {
      recipient,
      number,
      uuid,
      username,
      name: stringOrNull(item.name),
      profileName: profileName(item),
      blocked: item.blocked === true,
    });
  }
  return [...rows.values()];
}

export function groupsFromRpc(result: unknown): GroupRow[] {
  const rows = new Map<string, GroupRow>();
  for (const item of asList(result)) {
    if (!isRecord(item)) continue;
    const groupId = stringOrNull(item.groupId) ?? stringOrNull(item.id);
    if (!groupId) continue;
    const members = item.members;
    const memberCount =
      typeof item.memberCount === "number"
        ? item.memberCount
        : Array.isArray(members)
          ? members.length
          : 0;
    rows.set(groupId, {
      groupId,
      name: stringOrNull(item.name),
      description: stringOrNull(item.description),
      memberCount,
    });
  }
  return [...rows.values()];
}

function profileName(value: Record<string, unknown>): string | null {
  if (isRecord(value.profile)) {
    const given = stringOrNull(value.profile.givenName);
    const family = stringOrNull(value.profile.familyName);
    const joined = [given, family].filter((part): part is string => part !== null).join(" ");
    if (joined.length > 0) return joined;
  }
  return stringOrNull(value.profileName) ?? stringOrNull(value.givenName);
}

function asList(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  if (isRecord(result)) {
    const arrays = Object.values(result).filter((value): value is unknown[] => Array.isArray(value));
    if (arrays.length === 1) {
      const only = arrays[0];
      if (only) return only;
    }
  }
  throw new Error("signal-cli returned an unexpected list");
}
