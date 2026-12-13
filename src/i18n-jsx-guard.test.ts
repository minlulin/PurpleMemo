// Localization gate: no screen text may be written straight into JSX.
//
// `i18n.test.ts` proves the catalogues are complete; it cannot see a page that
// never asks them. The More page shipped 13 English cards and an English title
// that way (review #26) — every Burmese user saw English, and every check was
// green. This test reads the `.tsx` sources and fails on:
//
//   1. text between tags:  <h2 className="x">All tools</h2>
//   2. a literal in a user-visible prop:  placeholder="Jot something down"
//
// An expression (`{t("nav.more")}`, `{formatDate(locale, d)}`) is not a
// literal and passes. So do the deliberate exceptions listed below — brand
// names and units, which are the same in both languages.
//
// A source test rather than a rendered one, for the same reason as
// `pages/hint-placement.test.ts`: there is no render harness, and the property
// is textual — is this word a literal or a lookup?

import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/** `src/`, so reported paths read like the repository's own. */
const SRC = dirname(fileURLToPath(import.meta.url));

/** Props that reach the user's eyes or a screen reader. */
const TEXT_PROPS = [
  "aria-label",
  "aria-description",
  "aria-roledescription",
  "aria-placeholder",
  "alt",
  "label",
  "placeholder",
  "title",
];

/**
 * Words that are the same in English and Burmese: the product name, format
 * names, and the units the app prints next to a number. Matching is
 * case-insensitive on the whole text, so a card title of exactly "Markdown"
 * passes and "Markdown export" does not.
 */
const ALLOWED_TEXT = new Set([
  "purple memo", // brand name
  "markdown", // format name
  "csv", // format name
  "vcard", // format name
  "pin", // the app's own term, kept in Latin letters
  "mmk", // currency code
  "kg", // unit
  "g",
  "km", // unit
  "m",
  "cm", // unit
  "ml", // unit
  "l",
  "gb",
  "mb", // unit
  "kb",
  "b",
  "pdf", // format name
  "qr", // format name
  "usb",
  "sms",
  "http",
  "https",
  "www",
  "id",
  // Key names on the keyboard, printed as the key itself.
  "esc",
  "tab",
  "enter",
  "space",
  "delete",
  // Algorithm and cipher names: a name is not a sentence.
  "pbkdf2-sha256",
  "aes-256-gcm",
  // A date-format example (`MM-DD`), the same in both languages.
  "mm-dd",
  // The pairing link's scheme, shown as an example to type.
  "purplememo-pair://v1?…",
]);

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(path);
    return entry.name.endsWith(".tsx") ? [path] : [];
  });
}

/** Comments hold prose about the UI, not UI — strip them before scanning. */
function stripComments(raw: string): string {
  return (
    raw
      // Block comments become spaces, never lines: the reported line numbers
      // must point at the file, not at the stripped copy.
      .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
      .replace(/(?<=^|[\s;{}])\/\/[^\n]*/gm, "")
  );
}

/** `&nbsp;` and friends are not words. */
function withoutEntities(text: string): string {
  return text.replace(/&[#a-z0-9]+;/gi, "");
}

function hasWords(text: string): boolean {
  return /[A-Za-z]{2,}/.test(withoutEntities(text));
}

/** Remove JSX expression containers while preserving literal text around them. */
function stripExpressions(text: string): string {
  let depth = 0;
  let literal = "";
  for (const char of text) {
    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char === "}" && depth > 0) {
      depth -= 1;
      continue;
    }
    if (depth === 0) literal += char;
  }
  return literal;
}

/** True for text the allowlist excuses (brand, unit, format). */
function allowed(text: string): boolean {
  return ALLOWED_TEXT.has(text.trim().toLowerCase());
}

/**
 * Text sitting between a tag and its closing tag on one line.
 *
 * The `</` is what makes this JSX and not TypeScript: `Promise<void>` and
 * `new Map<string, X>` are generics, and `a > b < c` is a comparison — none of
 * them end at a closing tag, so none of them are read as children.
 */
function tagText(line: string): string[] {
  return [...line.matchAll(/>([^<]*)<\//g)]
    .map((match) => stripExpressions(match[1] ?? "").trim())
    .filter((text) => hasWords(text) && !allowed(text));
}

/** A JSX text node that sits alone on its own line, after a tag. */
function ownLineText(lines: string[], index: number): string | null {
  const line = stripExpressions((lines[index] ?? "").trim());
  if (/[<>{}=()[\];]/.test(line)) return null;
  if (!hasWords(line) || allowed(line)) return null;
  const previous = (lines[index - 1] ?? "").trim();
  // An arrow (`=>`) also ends in `>` but opens no element.
  if (!previous.endsWith(">") || previous.endsWith("=>")) return null;
  // A text node is followed by the closing tag it belongs to; a statement
  // followed by `.map(` or `)` is not text.
  const next = lines.slice(index + 1).find((l) => l.trim() !== "") ?? "";
  if (!next.trim().startsWith("</")) return null;
  return line;
}

/** Literal text spread over several lines between a simple pair of tags. */
function multilineTagText(source: string): { line: number; text: string }[] {
  const found: { line: number; text: string }[] = [];
  for (const match of source.matchAll(
    /<[A-Za-z][^<>]*>[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*<\//g,
  )) {
    const body = match[1] ?? "";
    // Nested tags need a JSX-aware parser; skip them here because their own
    // same-line or own-line text nodes are scanned separately.
    if (body.includes("<") || body.includes(">")) continue;
    const text = stripExpressions(body).replace(/\s+/g, " ").trim();
    if (!hasWords(text) || allowed(text)) continue;
    const offset = (match.index ?? 0) + match[0].indexOf(body);
    const line = source.slice(0, offset).split(/\r?\n/).length;
    found.push({ line, text });
  }
  return found;
}

/** Literal values in the props a user can read. */
function literalProps(line: string): string[] {
  const found: string[] = [];
  for (const prop of TEXT_PROPS) {
    const pattern = new RegExp(
      `(?<![-\\w])${prop}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|\\{\\s*(?:"([^"]*)"|'([^']*)')\\s*\\})`,
      "g",
    );
    for (const match of line.matchAll(pattern)) {
      const value = [match[1], match[2], match[3], match[4]]
        .find((candidate) => candidate !== undefined)
        ?.trim();
      if (value !== undefined && hasWords(value) && !allowed(value)) {
        found.push(`${prop}="${value}"`);
      }
    }
  }
  return found;
}

test("the sweep sees the files it guards", () => {
  const files = tsxFiles(SRC);
  // A guard that silently scans nothing is worse than no guard.
  assert.ok(files.length >= 60, `expected the .tsx tree, saw ${files.length}`);
  assert.ok(
    tsxFiles(SRC).some((file) => file.endsWith("MorePage.tsx")),
    "the More page — the regression this guard exists for — must be scanned",
  );
});

test("no component or page writes English into JSX", () => {
  const offenders: string[] = [];
  for (const file of tsxFiles(SRC)) {
    const rel = relative(SRC, file).split(sep).join("/");
    const stripped = stripComments(readFileSync(file, "utf8"));
    const lines = stripped.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const where = `${rel}:${index + 1}`;
      for (const text of tagText(line))
        offenders.push(`${where} [text] ${text}`);
      for (const prop of literalProps(line)) {
        offenders.push(`${where} [prop] ${prop}`);
      }
      const own = ownLineText(lines, index);
      if (own !== null) offenders.push(`${where} [text] ${own}`);
    }
    for (const { line, text } of multilineTagText(stripped)) {
      offenders.push(`${rel}:${line} [text] ${text}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    "screen text must come from the catalogue through t(...), not from a literal",
  );
});

test("the scanner catches JSX literal bypass shapes", () => {
  assert.deepEqual(
    literalProps("<button aria-label={\"Delete item\"} title='Close panel' />"),
    ['aria-label="Delete item"', 'title="Close panel"'],
  );
  assert.deepEqual(tagText("<p>Hello {name}, welcome</p>"), [
    "Hello , welcome",
  ]);
  assert.equal(
    ownLineText(["<p>", "— Welcome to Purple Memo", "</p>"], 1),
    "— Welcome to Purple Memo",
  );
  assert.deepEqual(multilineTagText("<p>\n  First line\n  Second line\n</p>"), [
    { line: 2, text: "First line Second line" },
  ]);
});
