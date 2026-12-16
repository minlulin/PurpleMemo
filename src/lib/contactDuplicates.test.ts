import { strict as assert } from "node:assert";
import { test } from "node:test";

import { findContactDuplicateGroups } from "./contactDuplicates.ts";
import type { ContactChannelRow, ContactRow } from "./types.ts";

function contact(id: number, name: string): ContactRow {
  return {
    id,
    name,
    address: "",
    birthday: null,
    notes: "",
    created_at: "2026-01-01",
    org: "",
    title: "",
    nickname: "",
    photo: "",
  };
}

function channel(
  id: number,
  contactId: number,
  kind: ContactChannelRow["kind"],
  value: string,
  sortOrder = 0,
): ContactChannelRow {
  return {
    id,
    contact_id: contactId,
    kind,
    value,
    is_primary: sortOrder === 0 ? 1 : 0,
    sort_order: sortOrder,
  };
}

test("findContactDuplicateGroups returns nothing for zero, one or distinct contacts", () => {
  assert.deepEqual(findContactDuplicateGroups([], []), []);
  assert.deepEqual(findContactDuplicateGroups([contact(1, "Mya")], []), []);
  const contacts = [contact(1, "Mya"), contact(2, "Aung"), contact(3, "Ko Ko")];
  const channels = [
    channel(1, 1, "phone", "09111"),
    channel(2, 2, "phone", "09222"),
    channel(3, 3, "email", "koko@mail.com"),
  ];
  assert.deepEqual(findContactDuplicateGroups(contacts, channels), []);
});

test("findContactDuplicateGroups groups three contacts with the same normalized name", () => {
  const contacts = [
    contact(1, "Aung Aung"),
    contact(2, "  aung   aung "),
    contact(3, "Other"),
    contact(4, "AUNG AUNG"),
  ];
  const channels = [
    channel(1, 1, "phone", "09111"),
    channel(2, 4, "phone", "09111"),
    channel(3, 4, "email", "aung@mail.com", 1),
    channel(4, 3, "phone", "09333"),
  ];
  const groups = findContactDuplicateGroups(contacts, channels);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.key, "1-2-4");
  assert.deepEqual(
    groups[0]?.contacts.map((row) => row.id),
    [1, 2, 4],
  );
  assert.deepEqual(
    groups[0]?.channels.map((row) => row.id),
    [1, 2, 3],
  );
});

test("findContactDuplicateGroups joins contacts through a shared normalized channel", () => {
  const contacts = [
    contact(1, "Mya"),
    contact(2, "Mya Hlaing"),
    contact(3, "Ma Hlaing"),
    contact(4, "Different"),
  ];
  const channels = [
    channel(1, 1, "phone", "+95 9 111 222"),
    channel(2, 3, "phone", "+959111222"),
    channel(3, 3, "email", "Mya@Mail.com"),
    channel(4, 2, "email", "mya@mail.com"),
    channel(5, 2, "other", "Telegram: MM"),
    channel(6, 4, "other", "telegram: mm"),
  ];
  const groups = findContactDuplicateGroups(contacts, channels);
  assert.equal(groups.length, 1);
  assert.deepEqual(
    groups[0]?.contacts.map((row) => row.id),
    [1, 2, 3, 4],
  );
});

test("findContactDuplicateGroups ignores blank and missing-contact channels", () => {
  const contacts = [contact(1, "Mya"), contact(2, "Aung")];
  const channels = [
    channel(1, 1, "phone", "   "),
    channel(2, 2, "phone", "   "),
    channel(3, 1, "email", ""),
    channel(4, 2, "email", ""),
    channel(5, 1, "other", "Telegram: mya"),
    channel(6, 99, "other", "Telegram: mya"),
  ];
  assert.deepEqual(findContactDuplicateGroups(contacts, channels), []);
});
