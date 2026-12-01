// vCard (.vcf) reading: the parser half of contact import. Pure functions and
// no dependency — a phone export is a small text format with three generations
// still in the wild (2.1, 3.0, 4.0), and the differences that matter here are
// all lexical:
//
//  - 2.1 encodes any non-ASCII text as quoted-printable
//    (`FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:=E1=80=99...`), so a Burmese
//    address book only imports correctly if those runs are decoded as bytes and
//    read back as the charset the card names;
//  - 2.1 writes bare type params (`TEL;CELL;HOME:`), where 3.0/4.0 write
//    `TYPE=cell,home` — both mean the same list;
//  - text values carry backslash escapes (`\,` `\;` `\\` `\n`), and structured
//    values (N, ADR, ORG, CATEGORIES) use escaped `;` and `,` as separators, so
//    a value may only be split on an UNESCAPED separator.
//
// Mapping a card to a contact row lives in `contactImport.ts`; this file only
// turns text into properties. Unknown properties are kept as parsed and simply
// ignored by the mapper — a newer card must never fail an import.
//
// Every value a card can carry is bounded, because the file is whatever the
// user picked: a single photo is refused above [`MAX_VCARD_PHOTO_BYTES`].

/**
 * The most photo bytes one card may carry (~2 MiB). A phone export's contact
 * photos are thumbnails; anything larger is a deliberate image, and storing it
 * would put a multi-megabyte data URI into the `contacts` row — and from there
 * into every backup.
 */
export const MAX_VCARD_PHOTO_BYTES = 2 * 1024 * 1024;

export interface VcardProperty {
  /** Group prefix (`item1` in `item1.TEL`), `""` when the card carries none. */
  group: string;
  /** Upper-case property name, e.g. `TEL`. */
  name: string;
  /** Upper-case parameter names, each with its (comma-split) values. */
  params: Record<string, string[]>;
  /** The value as text: unfolded, quoted-printable decoded, still escaped. */
  value: string;
  /**
   * The value before encoded-word decoding — the raw unfolded text. Binary
   * properties (PHOTO) are decoded from this, because a quoted-printable photo
   * is bytes, not text, and decoding it as UTF-8 would corrupt it.
   */
  rawValue: string;
}

export interface VcardCard {
  /** `2.1`, `3.0`, `4.0`, or `""` when the card carried no VERSION. */
  version: string;
  properties: VcardProperty[];
}

/** `TEL;CELL:HOME:` — the 2.1 form puts the encoding where a param goes. */
const BARE_ENCODINGS = new Set([
  "QUOTED-PRINTABLE",
  "QUOTEDPRINTABLE",
  "BASE64",
  "B",
  "8BIT",
  "7BIT",
  "BINARY",
]);

/**
 * Split at the first `separator` that is not inside a quoted parameter value:
 * `PHOTO;MEDIATYPE="image/jpeg":...` has a `:` inside the quotes, and a plain
 * `indexOf(":")` would cut the property in the middle of its media type.
 */
function splitFirst(text: string, separator: string): [string, string] {
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') quoted = !quoted;
    else if (!quoted && char === separator) {
      return [text.slice(0, index), text.slice(index + 1)];
    }
  }
  return [text, ""];
}

/** `a;b;"c;d"` -> `["a", "b", "c;d"]` — quotes are stripped. */
function splitOutsideQuotes(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of text) {
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && char === ";") {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

function addParam(
  params: Record<string, string[]>,
  name: string,
  values: string[],
): void {
  const existing = params[name] ?? [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed !== "" && !existing.includes(trimmed)) existing.push(trimmed);
  }
  params[name] = existing;
}

/** Strip a BOM, normalise line endings, and join folded continuation lines. */
/**
 * True when a raw property line declares quoted-printable — as an
 * `ENCODING=QUOTED-PRINTABLE` param or as the bare 2.1 token. Only the part
 * before the first unquoted `:` is inspected, so a value that merely
 * mentions the words cannot fake the declaration.
 */
function declaresQuotedPrintable(line: string): boolean {
  const [left] = splitFirst(line, ":");
  return splitOutsideQuotes(left)
    .slice(1)
    .some((part) => {
      const trimmed = part.trim().toUpperCase();
      return (
        trimmed === "QUOTED-PRINTABLE" ||
        trimmed === "QUOTEDPRINTABLE" ||
        trimmed === "ENCODING=QUOTED-PRINTABLE" ||
        trimmed === "ENCODING=QUOTEDPRINTABLE"
      );
    });
}

function unfoldedLines(text: string): string[] {
  const lines: string[] = [];
  for (const line of text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")) {
    const previous = lines[lines.length - 1];
    // A continuation starts with exactly one space or tab (RFC 6350 §3.2); the
    // whitespace itself is not part of the value. When the folded line ends in
    // `=`, that `=` is either the fold's own separator followed by base64 or a
    // quoted-printable soft break; dropping it keeps both decoders aligned.
    if (previous !== undefined && /^[ \t]/.test(line)) {
      lines[lines.length - 1] = previous + line.slice(1);
      continue;
    }
    // A quoted-printable value may also be soft-broken without the leading
    // whitespace (`...=E1=80=` + newline + `90...`). In QP a trailing `=`
    // IS the soft break — a literal trailing `=` would be encoded `=3D` —
    // so when the previous line declares QUOTED-PRINTABLE and ends in `=`,
    // the next line is value text even when it contains a `:` (a NOTE can
    // hold "world: tail"). The QP declaration is what keeps a base64 value
    // ending in `=` padding from swallowing the line after it: base64
    // lines never declare QP. The card markers are never value text.
    if (
      previous?.endsWith("=") &&
      declaresQuotedPrintable(previous) &&
      line !== "" &&
      line !== "END:VCARD" &&
      line !== "BEGIN:VCARD"
    ) {
      lines[lines.length - 1] = previous + line;
      continue;
    }
    lines.push(line);
  }
  return lines;
}

function parseProperty(line: string): VcardProperty | null {
  const [left, rawValue] = splitFirst(line, ":");
  const parts = splitOutsideQuotes(left);
  const rawName = (parts[0] ?? "").trim();
  if (rawName === "") return null;
  // `item1.TEL` — the group is a reference to a grouped Apple property and has
  // no meaning for a contact row; dropping it loses nothing.
  const dot = rawName.lastIndexOf(".");
  const group = dot > 0 ? rawName.slice(0, dot) : "";
  const name = (dot > 0 ? rawName.slice(dot + 1) : rawName).toUpperCase();
  const params: Record<string, string[]> = {};
  for (const part of parts.slice(1)) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const [rawKey, rawParamValue] = splitFirst(trimmed, "=");
    const key = rawKey.trim();
    if (key === "") continue;
    if (rawParamValue === "" && !trimmed.includes("=")) {
      const upper = trimmed.toUpperCase();
      if (BARE_ENCODINGS.has(upper)) addParam(params, "ENCODING", [upper]);
      else addParam(params, "TYPE", [upper]);
      continue;
    }
    addParam(
      params,
      key.toUpperCase(),
      splitOutsideQuotes(rawParamValue).flatMap((value) => value.split(",")),
    );
  }
  return { group, name, params, value: rawValue, rawValue };
}

/**
 * Quoted-printable `=XX` runs to bytes. Characters that are not encoded
 * contribute their UTF-8 bytes, which is what lets a card that mixes literal
 * multi-byte text with `=XX` runs decode to the same bytes either way. A `=`
 * that ends a line is the format's soft break and is dropped.
 */
function quotedPrintableBytes(text: string): Uint8Array {
  const encoder = new TextEncoder();
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char !== "=") {
      bytes.push(...encoder.encode(char));
      continue;
    }
    if (text[index + 1] === "\n") {
      index += 1; // soft break
      continue;
    }
    const hex = text.slice(index + 1, index + 3);
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    }
    // Any other `=` is malformed; dropping it keeps the rest of the value.
  }
  return Uint8Array.from(bytes);
}

/**
 * Decode bytes as the charset the card names. `TextDecoder` knows every label
 * the platform does; an unknown one falls back to UTF-8 rather than failing the
 * import, because a mis-labelled charset should cost the user accents, not the
 * whole card.
 */
function decodeBytes(bytes: Uint8Array, charset: string | undefined): string {
  const label = (charset ?? "").trim().toLowerCase();
  const tag = label === "" ? "utf-8" : label;
  try {
    return new TextDecoder(tag).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function encodingOf(property: VcardProperty): string {
  return (property.params.ENCODING?.[0] ?? "").trim().toUpperCase();
}

function charsetOf(property: VcardProperty): string | undefined {
  return property.params.CHARSET?.[0];
}

/**
 * The value with its encoded words decoded: quoted-printable runs become the
 * text they encode. `rawValue` stays available for binary properties.
 */
function decodePropertyValue(property: VcardProperty): string {
  const encoding = encodingOf(property);
  if (encoding === "QUOTED-PRINTABLE" || encoding === "QUOTEDPRINTABLE") {
    return decodeBytes(
      quotedPrintableBytes(property.rawValue),
      charsetOf(property),
    );
  }
  return property.rawValue;
}

/**
 * vCard text escapes: `\\` -> `\`, `\,` -> `,`, `\;` -> `;`, and `\n`/`\N` ->
 * a newline. Any other escaped character stands for itself.
 */
export function unescapeVcardText(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = value[index + 1];
    if (next === undefined) {
      out += char;
      continue;
    }
    index += 1;
    out += next === "n" || next === "N" ? "\n" : next;
  }
  return out;
}

/**
 * Split a structured value on an UNESCAPED separator — `;` for N/ADR/ORG
 * components, `,` for a list — leaving each part still escaped, so the caller
 * unescapes each one. `a\,b;c` is two components, the first containing a comma.
 */
export function splitVcardValues(value: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === "\\" && index + 1 < value.length) {
      current += char + value[index + 1];
      index += 1;
      continue;
    }
    if (char === separator) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

/**
 * Parse every card in a file. Cards outside `BEGIN:VCARD`/`END:VCARD` are
 * ignored, blank lines between cards are fine, and a file may mix versions —
 * Android exports are 2.1, Google Contacts 3.0 and iOS either 3.0 or 4.0, and a
 * user's "all contacts" file is often a concatenation of several exports.
 */
export function parseVcards(text: string): VcardCard[] {
  const cards: VcardCard[] = [];
  let lines: string[] | null = null;
  for (const line of unfoldedLines(text)) {
    const marker = line.trim().toUpperCase();
    if (marker === "BEGIN:VCARD") {
      lines = [];
      continue;
    }
    if (marker === "END:VCARD") {
      if (lines !== null) cards.push(cardOf(lines));
      lines = null;
      continue;
    }
    if (lines !== null) lines.push(line);
  }
  return cards;
}

function cardOf(lines: string[]): VcardCard {
  let version = "";
  const properties: VcardProperty[] = [];
  for (const line of lines) {
    if (line.trim() === "") continue;
    const property = parseProperty(line);
    if (property === null) continue;
    property.value = decodePropertyValue(property);
    if (property.name === "VERSION") version = property.value.trim();
    properties.push(property);
  }
  return { version, properties };
}

/** `PHOTO;TYPE=JPEG` (2.1) or `PHOTO;MEDIATYPE=image/png` (3.0+). */
function photoMediaType(property: VcardProperty): string {
  const declared = (
    property.params.MEDIATYPE?.[0] ??
    property.params.TYPE?.[0] ??
    ""
  )
    .trim()
    .toLowerCase();
  if (declared === "") return "image/jpeg";
  if (declared.includes("/")) return declared;
  // 2.1 names the format alone: JPEG, PNG, GIF, BMP…
  if (declared === "jpg") return "image/jpeg";
  return `image/${declared}`;
}

/** Decoded byte count of a base64 payload, without decoding it. */
function base64Bytes(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

function base64ToBytes(base64: string): Uint8Array | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * A card's photo, ready to store: a `data:` URI built from the binary the card
 * carried, a 4.0 data URI as-is, or an http(s) URL as-is. `bytes` is the
 * decoded size (0 for a URL) so the caller can refuse an oversized photo
 * BEFORE it reaches a row. Returns null when the property carries no usable
 * image — an unreadable photo costs that field, not the card.
 */
export function vcardPhoto(
  property: VcardProperty,
): { uri: string; bytes: number } | null {
  const raw = property.rawValue.trim();
  if (/^https?:\/\//i.test(raw)) return { uri: raw, bytes: 0 };
  if (/^data:/i.test(raw)) {
    const base64 = raw.slice(raw.indexOf(",") + 1);
    return { uri: raw, bytes: base64Bytes(base64) };
  }
  const encoding = encodingOf(property);
  if (encoding === "QUOTED-PRINTABLE" || encoding === "QUOTEDPRINTABLE") {
    const bytes = quotedPrintableBytes(property.rawValue);
    if (bytes.length === 0) return null;
    return {
      uri: dataUri(photoMediaType(property), bytes),
      bytes: bytes.length,
    };
  }
  // Everything else a 2.1/3.0 card carries in PHOTO is base64, wrapped across
  // lines with QP-style soft breaks or plain folding; whitespace is not data.
  const base64 = raw.replace(/\s+/g, "");
  if (base64 === "") return null;
  const bytes = base64ToBytes(base64);
  if (bytes === null) return null;
  return { uri: dataUri(photoMediaType(property), bytes), bytes: bytes.length };
}

function dataUri(mediaType: string, bytes: Uint8Array): string {
  let binary = "";
  // Chunked so a 2 MB photo does not spread a megabyte-long argument list into
  // `String.fromCharCode`.
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return `data:${mediaType};base64,${btoa(binary)}`;
}
