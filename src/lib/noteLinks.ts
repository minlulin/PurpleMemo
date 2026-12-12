// Wiki-style links between notes: `[[Note name]]` inside note and journal
// text (0.7.0).
//
// A link is only TEXT inside the note body. That is the design, not a shortcut:
// the text already travels to the phone through the ordinary note sync, so a
// link needs no new table, no new sync table, and no schema change — and a
// link written on one device resolves on the other, because both resolve it
// against the titles each device already holds.
//
// The rules, all in this one file so the renderer, the backlink scan and the
// tests agree:
//
// - Syntax: `[[name]]`, optionally `[[name|label]]` where the label is the
//   text the reader sees. A name may not be empty and may not contain `[`,
//   `]`, `|` or a line break.
// - Code stays code: a link inside a fenced block, an indented block or an
//   inline code span is literal text, never a link. The same carve-out the
//   excerpt builder makes (`notes.ts`), because a note ABOUT this syntax must
//   be able to show it.
// - Matching is by title, case-insensitively, and trimmed: `[[ Trip ]]` and
//   `[[trip]]` both find the note titled "Trip". Burmese titles need no
//   special casing — `toLowerCase` is a no-op on the Myanmar script, so a
//   Burmese name matches exactly as typed, and the trim is `String.trim`.
// - Duplicate titles are normal here (nothing stops two notes called
//   "Trip"). A name with more than one match is AMBIGUOUS: the link renders
//   but opens nothing, and the reader is told how many notes share the name
//   and to rename one. Guessing the newest would open the wrong note silently.
// - A name with no match is MISSING: the link renders dashed, and clicking it
//   offers to create a note with that title. Creating is the caller's job —
//   this file decides, the pages write.
// - Resolution happens at READ time against the live titles. Rename a note
//   and every link to its old name goes missing until the text is edited;
//   that is the honest behaviour for a text link, and it is why no stored
//   link table would tell the truth any better.

import type { DataDriver } from "../data/driver.ts";

/** One `[[...]]` occurrence: its name, its shown label, and where it sits. */
export interface WikiLink {
  /** The note title inside the brackets, trimmed. */
  name: string;
  /** What the reader sees: the label after `|`, else the name. */
  label: string;
  /** Character offsets of the whole `[[...]]` in the source. */
  start: number;
  end: number;
}

/**
 * A link's verdict against the notes that exist. Three outcomes, never a
 * guess: one match opens it, none offers to create it, several refuse to pick.
 */
export type WikiLinkTarget =
  | { kind: "one"; id: number }
  | { kind: "missing" }
  | { kind: "ambiguous"; count: number };

/** The slice of a note row the resolver and the backlink scan read. */
export interface TitleContentRow {
  id: number;
  title: string;
  content: string;
}

/** One note (or journal day) whose text links to a title. */
export interface Backlink {
  kind: "note" | "journal";
  /** Note id, or the journal `entry_date`. */
  key: number | string;
  /** The linking note's title, or the journal date — what the row shows. */
  label: string;
}

/** A name the scanner accepts: non-empty, no bracket, pipe or line break. */
const NAME_OK = /^[^[\]|\r\n]+$/u;

/** Trim a typed name the way a title is written: no edge space survives. */
export function normalizeWikiName(raw: string): string {
  return raw.trim();
}

/**
 * The character ranges of `content` that are code — fenced blocks, indented
 * blocks and inline spans — where `[[...]]` is literal text.
 *
 * Line-based, like the excerpt builder: a fence opens on a line starting with
 * ``` or ~~~ (up to three leading spaces) and closes on the same marker; an
 * indented block is four-or-more leading spaces at a line start. Inline spans
 * are matched per line because a code span cannot cross a line break in the
 * notes this app renders.
 */
function codeRanges(content: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let fence: string | null = null;
  let fenceStart = 0;
  let offset = 0;
  for (const line of content.split("\n")) {
    const lineStart = offset;
    const lineEnd = offset + line.length;
    offset = lineEnd + 1; // the "\n" itself
    const fenceMatch = /^ {0,3}(```+|~~~+)/u.exec(line);
    if (fence !== null) {
      if (fenceMatch?.[1]?.startsWith(fence[0] as string)) {
        ranges.push([fenceStart, lineEnd]);
        fence = null;
      }
      continue;
    }
    if (fenceMatch !== null) {
      fence = fenceMatch[1] as string;
      fenceStart = lineStart;
      continue;
    }
    if (/^(?: {4}|\t)/u.test(line)) {
      ranges.push([lineStart, lineEnd]);
      continue;
    }
    // Inline code spans on this line: a run of backticks closed by the same run.
    let i = 0;
    while (i < line.length) {
      if (line[i] !== "`") {
        i += 1;
        continue;
      }
      let j = i;
      while (j < line.length && line[j] === "`") j += 1;
      const ticks = line.slice(i, j);
      const close = line.indexOf(ticks, j);
      if (close === -1) break;
      ranges.push([lineStart + i, lineStart + close + ticks.length]);
      i = close + ticks.length;
    }
  }
  if (fence !== null) ranges.push([fenceStart, content.length]);
  return ranges;
}

function insideRanges(
  start: number,
  end: number,
  ranges: Array<[number, number]>,
): boolean {
  return ranges.some(([from, to]) => start >= from && end <= to);
}

/**
 * Every wiki link in `content`, in order, with code spans excluded.
 *
 * `[[name]]` and `[[name|label]]`. The name is trimmed; an empty name, a name
 * with a bracket or pipe, or a link inside code yields nothing — the text
 * stays exactly as written.
 */
export function findWikiLinks(content: string): WikiLink[] {
  if (!content.includes("[[")) return [];
  const code = codeRanges(content);
  const links: WikiLink[] = [];
  const pattern = /\[\[([^[\]\r\n]+)\]\]/gu;
  for (
    let match = pattern.exec(content);
    match !== null;
    match = pattern.exec(content)
  ) {
    const inner = match[1] as string;
    const pipe = inner.indexOf("|");
    const rawName = pipe === -1 ? inner : inner.slice(0, pipe);
    const rawLabel = pipe === -1 ? undefined : inner.slice(pipe + 1);
    const name = normalizeWikiName(rawName);
    if (name.length === 0 || !NAME_OK.test(name)) continue;
    const label =
      rawLabel !== undefined && rawLabel.trim().length > 0
        ? rawLabel.trim()
        : name;
    const start = match.index;
    const end = start + match[0].length;
    if (insideRanges(start, end, code)) continue;
    links.push({ name, label, start, end });
  }
  return links;
}

/**
 * Rewrite every wiki link in `content` as a markdown link to a query the app
 * owns — `purple-memo-note:<percent-encoded name>` — so the EXISTING markdown
 * pipeline renders it: the URL transform keeps the scheme, and the link
 * component routes the click. Code spans pass through untouched, because a
 * link inside code must stay literal text there too.
 *
 * The rewrite runs link by link over the offsets `findWikiLinks` reported, so
 * the brackets the scanner rejected (in code, empty, malformed) are never
 * touched.
 */
export function wikiLinksToMarkdown(content: string): string {
  const links = findWikiLinks(content);
  if (links.length === 0) return content;
  let out = "";
  let cursor = 0;
  for (const link of links) {
    out += content.slice(cursor, link.start);
    out += `[${link.label}](purple-memo-note:${encodeURIComponent(link.name)})`;
    cursor = link.end;
  }
  out += content.slice(cursor);
  return out;
}

/**
 * Read the name back out of a clicked `purple-memo-note:` href, or null when
 * the href is not one — including a malformed percent-encoding, which decodes
 * to nothing rather than throwing into a click handler.
 */
export function wikiNameFromHref(
  href: string | null | undefined,
): string | null {
  if (href === null || href === undefined) return null;
  const PREFIX = "purple-memo-note:";
  if (!href.startsWith(PREFIX)) return null;
  try {
    const name = decodeURIComponent(href.slice(PREFIX.length));
    return name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

/** The title key two names are compared by: trimmed, case folded. */
export function wikiTitleKey(title: string): string {
  return title.trim().toLowerCase();
}

/**
 * Resolve `name` against the titles that exist: one match opens, none is
 * missing, several are ambiguous. Matching is case-insensitive and trimmed on
 * both sides, so `[[ Trip ]]` finds "Trip".
 */
export function resolveWikiLink(
  name: string,
  notes: Iterable<Pick<TitleContentRow, "id" | "title">>,
): WikiLinkTarget {
  const key = wikiTitleKey(name);
  if (key.length === 0) return { kind: "missing" };
  const hits: number[] = [];
  for (const note of notes) {
    if (wikiTitleKey(note.title) === key) hits.push(note.id);
  }
  if (hits.length === 0) return { kind: "missing" };
  if (hits.length === 1) return { kind: "one", id: hits[0] as number };
  return { kind: "ambiguous", count: hits.length };
}

/**
 * Every note and journal day whose text links to `title` — the backlinks.
 *
 * Notes first (newest edit first, like every list in the app), then journal
 * days (newest first). A self-link is its own backlink: the note links to
 * itself and says so. Archived notes count — a link is a link, and hiding
 * archived backlinks would make the list change when a note is archived.
 */
export function findBacklinks(
  title: string,
  notes: Array<TitleContentRow & { updated_at?: string }>,
  journal: Array<{ entry_date: string; content: string }>,
): Backlink[] {
  const key = wikiTitleKey(title);
  if (key.length === 0) return [];
  const linksTo = (content: string): boolean =>
    findWikiLinks(content).some((link) => wikiTitleKey(link.name) === key);
  const noteHits = notes
    .filter((note) => linksTo(note.content))
    .sort((a, b) => {
      const byDate = (b.updated_at ?? "").localeCompare(a.updated_at ?? "");
      return byDate !== 0 ? byDate : b.id - a.id;
    })
    .map((note) => ({
      kind: "note" as const,
      key: note.id,
      label: note.title.trim().length > 0 ? note.title : note.title,
    }));
  const journalHits = journal
    .filter((entry) => linksTo(entry.content))
    .sort((a, b) => b.entry_date.localeCompare(a.entry_date))
    .map((entry) => ({
      kind: "journal" as const,
      key: entry.entry_date,
      label: entry.entry_date,
    }));
  return [...noteHits, ...journalHits];
}

/**
 * The note titles a resolver needs: id + title for every note, archived
 * included. A link to an archived note still opens it (the Notes page widens
 * its own filter for a focused note), so an archived title must resolve.
 */
export async function listNoteTitlesForLinks(
  driver: DataDriver,
): Promise<Array<Pick<TitleContentRow, "id" | "title">>> {
  return driver.query("SELECT id, title FROM notes ORDER BY id");
}

/**
 * Backlinks for one note title: every note body and journal entry that links
 * to it. Bodies are read in full because a link can sit anywhere in a note —
 * the 200-char list preview would miss most of them. A personal library is
 * thousands of notes, not millions (the same trade `onThisDay` makes).
 */
export async function listBacklinksForTitle(
  driver: DataDriver,
  title: string,
): Promise<Backlink[]> {
  const [notes, journal] = await Promise.all([
    driver.query<TitleContentRow & { updated_at: string }>(
      "SELECT id, title, content, updated_at FROM notes ORDER BY updated_at DESC, id DESC",
    ),
    driver.query<{ entry_date: string; content: string }>(
      "SELECT entry_date, content FROM journal_entries ORDER BY entry_date DESC",
    ),
  ]);
  return findBacklinks(title, notes, journal);
}
