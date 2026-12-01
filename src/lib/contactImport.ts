// Contacts import: the CSV row rules from the import plan §4, the vCard (.vcf)
// mapping a phone export needs, and the one-batch insert that follows both. No
// UI here — `ImportDialog` calls `mapContactRows` or `vcardToContacts` from its
// `parse` prop and `insertContacts` from its `onConfirm`.
//
// One import is ONE contact family: each contact row, then its channels, then
// its tags, all in a single `driver.batch` (a single SQLCipher transaction on
// the Rust side). A failure anywhere rolls the whole import back, so a partial
// address book can never be left behind.
//
// Duplicate policy is "always insert as new": no dedupe against existing
// contacts, no merge. Two rows with the same name are two people, exactly as
// two manual adds would be.

import type { BatchStatement, DataDriver } from "../data/driver.ts";
import { normalizeMonthDay } from "./contacts.ts";
import { cellValue, parseCsv, unescapeSpreadsheetCell } from "./csv.ts";
import { isValidISODate, todayLocal } from "./dates.ts";
import type { MessageKey } from "./i18n.ts";
import type { ContactChannelKind } from "./types.ts";
import {
  MAX_VCARD_PHOTO_BYTES,
  parseVcards,
  splitVcardValues,
  unescapeVcardText,
  type VcardProperty,
  vcardPhoto,
} from "./vcard.ts";

/** Common singular/plural header spellings accepted for Contacts CSV imports. */
export const CONTACT_CSV_ALIASES: Record<string, string> = {
  phone: "phones",
  email: "emails",
  other: "others",
  note: "notes",
  tag: "tags",
};

/** One channel as it will be inserted (primary/order already decided). */
export interface ImportedChannel {
  kind: ContactChannelKind;
  value: string;
  is_primary: number; // 0 | 1
  sort_order: number;
}

/** One accepted contact row, already validated and ready to bind. */
export interface ContactInsert {
  name: string;
  address: string;
  birthday: string | null;
  notes: string;
  /** Schema v16: employer and job title from ORG/TITLE (CSV has no column). */
  org: string;
  title: string;
  nickname: string;
  /** A `data:` URI or an http(s) URL; `""` when the card carried no photo. */
  photo: string;
  channels: ImportedChannel[];
  tags: string[];
}

/** One rejected row. */
export interface ContactImportError {
  /** 1-based DATA row — the header row is not row 1. */
  row: number;
  /** Translation key; the import dialog renders it in the active locale. */
  reason: MessageKey;
}

export interface ContactImportResult {
  valid: ContactInsert[];
  errors: ContactImportError[];
}

/**
 * Parse an optional birthday cell: empty -> null, strict calendar `YYYY-MM-DD`,
 * or month-day (`MM-DD`, `M-D`, `MM/DD`, or vCard `--MM-DD`) normalized to
 * `MM-DD` — matching the two birthday shapes `ContactsPage` and `contacts.ts`
 * support. Impossible calendar dates (`1990-02-30`, `02-30`) return `"invalid"`.
 */
function parseImportedBirthday(raw: string): string | null | "invalid" {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (isValidISODate(trimmed)) return trimmed;
  const mmddCandidate = trimmed.startsWith("--") ? trimmed.slice(2) : trimmed;
  const normalized = normalizeMonthDay(mmddCandidate);
  if (normalized !== null) return normalized;
  return "invalid";
}

/**
 * Split a `;` list into trimmed, formula-unescaped, non-empty values. Trimming
 * is what makes `"555-0100; 555-0101"` two usable numbers instead of one with a
 * leading space, and unescaping per item handles `"; '+95 9 777"` as well as a
 * leading `'+95 9 123` at the start of the cell.
 */
function splitValues(raw: string): string[] {
  return raw
    .split(";")
    .map((value) => unescapeSpreadsheetCell(value.trim()))
    .filter((value) => value !== "");
}

/**
 * Build the channel list in column order. `sort_order` is continuous across
 * phones → emails → others, and only the FIRST channel overall is primary,
 * even when a contact has no phone number and its first channel is an email.
 */
function channelsOf(
  phones: string,
  emails: string,
  others: string,
): ImportedChannel[] {
  const raw: { kind: ContactChannelKind; value: string }[] = [
    ...splitValues(phones).map((value) => ({ kind: "phone" as const, value })),
    ...splitValues(emails).map((value) => ({ kind: "email" as const, value })),
    ...splitValues(others).map((value) => ({ kind: "other" as const, value })),
  ];
  return raw.map((channel, index) => ({
    ...channel,
    is_primary: index === 0 ? 1 : 0,
    sort_order: index,
  }));
}

/**
 * Tags: trimmed, empty dropped, and de-duplicated WITHIN the row so the
 * UNIQUE (contact_id, tag) constraint can never be tripped by a single CSV
 * row. Order is preserved so the stored tags read like the file.
 */
function tagsOf(raw: string): string[] {
  return [...new Set(splitValues(raw))];
}

/**
 * Map parsed CSV rows to contact inserts, collecting per-row errors instead of
 * failing the whole import: one bad birthday must not cost the other 200
 * contacts. A row stops at its first bad value.
 */
export function mapContactRows(
  rows: Record<string, string>[],
): ContactImportResult {
  const valid: ContactInsert[] = [];
  const errors: ContactImportError[] = [];

  rows.forEach((row, index) => {
    const rowNumber = index + 1;

    const name = cellValue(row, "name").trim();
    if (name === "") {
      errors.push({ row: rowNumber, reason: "import.reason.nameRequired" });
      return;
    }

    const birthday = parseImportedBirthday(cellValue(row, "birthday"));
    if (birthday === "invalid") {
      errors.push({
        row: rowNumber,
        reason: "import.reason.birthday",
      });
      return;
    }

    valid.push({
      name,
      address: cellValue(row, "address"),
      birthday,
      notes: cellValue(row, "notes", ["note"]),
      // A CSV has no column for these; a vCard import does (v16).
      org: "",
      title: "",
      nickname: "",
      photo: "",
      channels: channelsOf(
        cellValue(row, "phones", ["phone"]),
        cellValue(row, "emails", ["email"]),
        cellValue(row, "others", ["other"]),
      ),
      tags: tagsOf(cellValue(row, "tags", ["tag"])),
    });
  });

  return { valid, errors };
}

// --- vCard (.vcf) mapping ------------------------------------------------------
// A phone export carries more than the CSV columns did: employer, job title,
// nickname, categories and a photo, which schema v16 stores on the contact. The
// parser (`vcard.ts`) hands over decoded properties; this section turns them
// into the same `ContactInsert` the CSV path produces, so one batch, one
// preview and one error list serve both files.

/**
 * `PREF` as 3.0/4.0 write it (`PREF=1`) or as 2.1 does (`TEL;PREF;CELL`), both
 * normalized into the bare `TYPE` list by the parser.
 */
function hasPref(property: VcardProperty): boolean {
  if ((property.params.TYPE ?? []).includes("PREF")) return true;
  return (property.params.PREF ?? []).some((value) =>
    /^(1|true|yes)$/i.test(value.trim()),
  );
}

/** The first non-empty value of these properties, unescaped and trimmed. */
function firstText(properties: VcardProperty[]): string {
  for (const property of properties) {
    const value = unescapeVcardText(property.value).trim();
    if (value !== "") return value;
  }
  return "";
}

/** Every non-empty value of these properties, one per line. */
function joinedText(properties: VcardProperty[]): string {
  return properties
    .map((property) => unescapeVcardText(property.value).trim())
    .filter((value) => value !== "")
    .join("\n");
}

/**
 * FN, else the N parts put back in reading order. N stores
 * `family;given;additional;prefix;suffix` — a display order would reverse the
 * first two — so a card without FN gets given, then family, then the rest.
 * Neither field at all means the card cannot be imported.
 */
function cardName(properties: VcardProperty[]): string {
  const formatted = firstText(
    properties.filter((property) => property.name === "FN"),
  );
  if (formatted !== "") return formatted;
  const structured = properties.find((property) => property.name === "N");
  if (structured === undefined) return "";
  const parts = splitVcardValues(structured.value, ";").map((part) =>
    unescapeVcardText(part).trim(),
  );
  const [family = "", given = "", ...rest] = parts;
  return [given, family, ...rest]
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join(" ");
}

/**
 * The card's channels in card order: TEL -> phone, EMAIL -> email, URL ->
 * `other`. The PREF channel wins the primary flag; otherwise it is the first,
 * exactly as the CSV path decides it.
 */
function vcardChannels(properties: VcardProperty[]): ImportedChannel[] {
  const raw: { kind: ContactChannelKind; value: string; pref: boolean }[] = [];
  for (const property of properties) {
    const kind: ContactChannelKind | null =
      property.name === "TEL"
        ? "phone"
        : property.name === "EMAIL"
          ? "email"
          : property.name === "URL"
            ? "other"
            : null;
    if (kind === null) continue;
    let value = unescapeVcardText(property.value).trim();
    // 4.0 writes `TEL;VALUE=uri:tel:+95...`; the scheme is not the number.
    if (kind === "phone") value = value.replace(/^tel:/i, "").trim();
    if (value === "") continue;
    raw.push({ kind, value, pref: hasPref(property) });
  }
  const preferred = raw.findIndex((channel) => channel.pref);
  const primary = preferred >= 0 ? preferred : 0;
  return raw.map((channel, index) => ({
    kind: channel.kind,
    value: channel.value,
    is_primary: index === primary ? 1 : 0,
    sort_order: index,
  }));
}

/** ADR components (7 of them), each kept when non-empty, joined with ", ". */
function cardAddress(properties: VcardProperty[]): string {
  const lines: string[] = [];
  for (const property of properties) {
    if (property.name !== "ADR") continue;
    const components = splitVcardValues(property.value, ";")
      .map((part) => unescapeVcardText(part).trim())
      .filter((part) => part !== "");
    if (components.length > 0) lines.push(components.join(", "));
  }
  return lines.join("\n");
}

/** ORG's components joined with " · ": a department belongs beside its company. */
function cardOrg(properties: VcardProperty[]): string {
  for (const property of properties) {
    if (property.name !== "ORG") continue;
    const parts = splitVcardValues(property.value, ";")
      .map((part) => unescapeVcardText(part).trim())
      .filter((part) => part !== "");
    if (parts.length > 0) return parts.join(" · ");
  }
  return "";
}

/** NICKNAME is a comma list in 3.0/4.0; the one text field keeps them all. */
function cardNickname(properties: VcardProperty[]): string {
  for (const property of properties) {
    if (property.name !== "NICKNAME") continue;
    const parts = splitVcardValues(property.value, ",")
      .map((part) => unescapeVcardText(part).trim())
      .filter((part) => part !== "");
    if (parts.length > 0) return parts.join(", ");
  }
  return "";
}

/** CATEGORIES -> tags, de-duplicated within the card like the CSV path. */
function cardTags(properties: VcardProperty[]): string[] {
  const tags: string[] = [];
  for (const property of properties) {
    if (property.name !== "CATEGORIES") continue;
    for (const part of splitVcardValues(property.value, ",")) {
      const tag = unescapeVcardText(part).trim();
      if (tag !== "" && !tags.includes(tag)) tags.push(tag);
    }
  }
  return tags;
}

/**
 * BDAY in the four shapes phones write: `19900418`, `1990-04-18`, `--0418` and
 * `--04-18`. Anything else is `null` — a birthday the app cannot place is not
 * a reason to refuse the contact (the CSV path is stricter only because a CSV
 * header promises the column's format).
 */
function vcardBirthday(raw: string): string | null {
  const value = raw.trim();
  if (value === "") return null;
  const compactFull = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (compactFull !== null) {
    const iso = `${compactFull[1]}-${compactFull[2]}-${compactFull[3]}`;
    return isValidISODate(iso) ? iso : null;
  }
  if (isValidISODate(value)) return value.slice(0, 10);
  const stripped = value.startsWith("--") ? value.slice(2) : value;
  const compactMonthDay = /^(\d{2})(\d{2})$/.exec(stripped);
  return normalizeMonthDay(
    compactMonthDay !== null
      ? `${compactMonthDay[1]}-${compactMonthDay[2]}`
      : stripped,
  );
}

/**
 * Map the cards in a `.vcf` file to contact inserts. One card is one row: the
 * 1-based card index is what an error reports, since a vCard has no header.
 *
 * A card is refused for exactly two reasons — no name (FN or N), or a photo
 * above [`MAX_VCARD_PHOTO_BYTES`] — and the second is refused rather than
 * truncated, because a silently halved photo reads as a corrupted avatar. An
 * unreadable birthday, address or photo field is dropped on its own instead.
 */
export function vcardToContacts(text: string): ContactImportResult {
  const valid: ContactInsert[] = [];
  const errors: ContactImportError[] = [];

  parseVcards(text).forEach((card, index) => {
    const rowNumber = index + 1;
    const properties = card.properties;

    const name = cardName(properties);
    if (name === "") {
      errors.push({ row: rowNumber, reason: "import.reason.nameRequired" });
      return;
    }

    const photos = properties
      .filter((property) => property.name === "PHOTO")
      .map((property) => vcardPhoto(property))
      .filter(
        (photo): photo is { uri: string; bytes: number } => photo !== null,
      );
    if (photos.some((photo) => photo.bytes > MAX_VCARD_PHOTO_BYTES)) {
      errors.push({ row: rowNumber, reason: "import.reason.photoTooLarge" });
      return;
    }

    valid.push({
      name,
      address: cardAddress(properties),
      birthday: vcardBirthday(
        firstText(properties.filter((property) => property.name === "BDAY")),
      ),
      notes: joinedText(
        properties.filter((property) => property.name === "NOTE"),
      ),
      org: cardOrg(properties),
      title: firstText(
        properties.filter((property) => property.name === "TITLE"),
      ),
      nickname: cardNickname(properties),
      photo: photos[0]?.uri ?? "",
      channels: vcardChannels(properties),
      tags: cardTags(properties),
    });
  });

  return { valid, errors };
}

/**
 * Is this file a vCard? Detection is by CONTENT, not by extension: the dialog
 * accepts both formats, phones hand the file over as `.vcf`, `.vcard` or
 * something with no extension at all, and a CSV exported from a phone's
 * address book can still be named `.vcf`. `BEGIN:VCARD` after a BOM and any
 * leading whitespace is the format's own signature.
 */
export function looksLikeVcard(text: string): boolean {
  return /^BEGIN:VCARD\b/i.test(text.replace(/^\uFEFF/, "").trimStart());
}

/**
 * Parse a contacts file of either format. This is what the import dialog
 * calls: one preview, one error list and one batch serve both, because
 * `vcardToContacts` and `mapContactRows` return the same shape.
 */
export function parseContactsFile(text: string): ContactImportResult {
  if (looksLikeVcard(text)) return vcardToContacts(text);
  return mapContactRows(parseCsv(text, ["name"], CONTACT_CSV_ALIASES).rows);
}

/**
 * Insert every accepted contact in ONE batch.
 *
 * A batch cannot hand a statement's generated id back to the next statement
 * (`driver.batch` returns nothing), so the channel and tag statements address
 * the contact this import just wrote with `MAX(id)` on `contacts`. Inside the
 * same transaction that is unambiguous — the connection is single and no other
 * writer can insert between statements — and it is chosen over
 * `last_insert_rowid()` because inserting a channel moves that value away from
 * the contact's id.
 *
 * `driver.batch` is one transaction on the Rust side (`db::batch`), so a
 * failing statement rolls every contact, channel and tag back.
 */
export async function insertContacts(
  driver: DataDriver,
  rows: ContactInsert[],
): Promise<void> {
  if (rows.length === 0) return;
  const createdAt = todayLocal();
  const statements: BatchStatement[] = [];
  for (const row of rows) {
    statements.push({
      sql: `INSERT INTO contacts (name, address, birthday, notes, org, title, nickname, photo, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        row.name,
        row.address,
        row.birthday,
        row.notes,
        row.org,
        row.title,
        row.nickname,
        row.photo,
        createdAt,
      ],
    });
    for (const channel of row.channels) {
      statements.push({
        sql: `INSERT INTO contact_channels (contact_id, kind, value, is_primary, sort_order)
              SELECT (SELECT MAX(id) FROM contacts), ?, ?, ?, ?`,
        params: [
          channel.kind,
          channel.value,
          channel.is_primary,
          channel.sort_order,
        ],
      });
    }
    for (const tag of row.tags) {
      statements.push({
        sql: `INSERT INTO contact_tags (contact_id, tag)
              SELECT (SELECT MAX(id) FROM contacts), ?`,
        params: [tag],
      });
    }
  }
  await driver.batch(statements);
}
