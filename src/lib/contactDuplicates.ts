// Duplicate-contact discovery for the address book.
//
// Two contacts are treated as possible duplicates when they share a normalized
// name or a normalized channel (phone, email or other). Groups are transitive:
// if A matches B by name and B matches C by phone, all three belong to one
// group. The result is only a suggestion — the user decides which contact to
// keep before a merge runs.

import type {
  ContactChannelKind,
  ContactChannelRow,
  ContactRow,
} from "./types.ts";

export interface ContactDuplicateGroup {
  /** Stable key for React and for merging: the member ids in list order. */
  readonly key: string;
  /** Members in the same order as the contact list passed in. */
  readonly contacts: ContactRow[];
  /** All channels of the members, in channel order. */
  readonly channels: ContactChannelRow[];
}

function normalizedName(name: string): string {
  return name.normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * The same key for duplicate matching and merge de-duplication, so a phone
 * written "09111" and another written "09 111" are grouped and then kept once.
 * Returns "" for a blank channel.
 */
export function contactChannelKey(
  kind: ContactChannelKind,
  value: string,
): string {
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (kind === "phone") {
    const compact = trimmed.replace(/^tel:/i, "").replace(/[^\d+]/g, "");
    return compact === "" ? "" : `phone:${compact}`;
  }
  return `${kind}:${trimmed.normalize("NFC").toLowerCase()}`;
}

export function findContactDuplicateGroups(
  contacts: readonly ContactRow[],
  channels: readonly ContactChannelRow[],
): ContactDuplicateGroup[] {
  const parent = new Map<number, number>();
  for (const contact of contacts) parent.set(contact.id, contact.id);

  const find = (id: number): number => {
    let root = id;
    while (parent.get(root) !== root) {
      root = parent.get(root) ?? root;
    }
    let current = id;
    while (current !== root) {
      const next = parent.get(current) ?? root;
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const union = (a: number, b: number) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent.set(rootB, rootA);
  };

  const firstByName = new Map<string, number>();
  for (const contact of contacts) {
    const key = normalizedName(contact.name);
    if (key === "") continue;
    const first = firstByName.get(key);
    if (first === undefined) firstByName.set(key, contact.id);
    else union(first, contact.id);
  }

  const firstByChannel = new Map<string, number>();
  for (const channel of channels) {
    if (!parent.has(channel.contact_id)) continue;
    const key = contactChannelKey(channel.kind, channel.value);
    if (key === "") continue;
    const first = firstByChannel.get(key);
    if (first === undefined) firstByChannel.set(key, channel.contact_id);
    else union(first, channel.contact_id);
  }

  const contactsByRoot = new Map<number, ContactRow[]>();
  for (const contact of contacts) {
    const root = find(contact.id);
    const members = contactsByRoot.get(root);
    if (members) members.push(contact);
    else contactsByRoot.set(root, [contact]);
  }

  const channelsByContact = new Map<number, ContactChannelRow[]>();
  for (const channel of channels) {
    const list = channelsByContact.get(channel.contact_id);
    if (list) list.push(channel);
    else channelsByContact.set(channel.contact_id, [channel]);
  }

  const groups: ContactDuplicateGroup[] = [];
  for (const members of contactsByRoot.values()) {
    if (members.length < 2) continue;
    groups.push({
      key: members.map((contact) => contact.id).join("-"),
      contacts: members,
      channels: members.flatMap(
        (contact) => channelsByContact.get(contact.id) ?? [],
      ),
    });
  }
  return groups;
}
