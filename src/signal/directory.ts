export interface ContactRecord {
  id: string;
  number: string | null;
  name: string | null;
  profileName: string | null;
  username: string | null;
}

export interface GroupRecord {
  id: string;
  name: string | null;
  description: string | null;
  membersJson: string;
}

export function parseContacts(value: unknown): ContactRecord[] {
  if (!Array.isArray(value)) return [];
  const contacts: ContactRecord[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const profile = asRecord(record.profile);
    const id = stringValue(record.uuid) ?? stringValue(record.aci) ?? stringValue(record.number);
    if (!id) continue;
    contacts.push({
      id,
      number: stringValue(record.number),
      name: stringValue(record.name) ?? stringValue(profile?.givenName),
      profileName: stringValue(record.profileName) ?? stringValue(profile?.givenName),
      username: stringValue(record.username),
    });
  }
  return contacts;
}

export function parseGroups(value: unknown): GroupRecord[] {
  if (!Array.isArray(value)) return [];
  const groups: GroupRecord[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = stringValue(record.id) ?? stringValue(record.groupId);
    if (!id) continue;
    const members = Array.isArray(record.members) ? record.members.filter((member) => typeof member === "string") : [];
    groups.push({
      id,
      name: stringValue(record.name),
      description: stringValue(record.description),
      membersJson: JSON.stringify(members),
    });
  }
  return groups;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
