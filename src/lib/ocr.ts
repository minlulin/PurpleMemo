// Text read off a document's pages, on this device only.
//
// A document in Purple Memo is a note that carries page photos (`photo_refs`),
// so the words read off those pages are a property of the note: they live in
// `notes.ocr_text` (schema v25) and in the same FTS index that searches the
// user's typing, which is the only reason to keep them at all. A search for a
// word that is nowhere in any note but is printed on a photographed receipt
// must find that receipt.
//
// Three decisions are stated here rather than discovered later:
//
// 1. **The engine is a seam over the device's own reader.** On Windows the
//    app uses the OS text recognizer (`Windows.Media.Ocr` through
//    `src-tauri/src/ocr.rs`): built in, offline, no download and no cloud.
//    On a device with no reader (Android today) the seam is
//    {@link NO_OCR_ENGINE}, which refuses loudly rather than returning an
//    empty string that would read as "the page is blank". The UI asks
//    {@link loadDeviceOcrEngine} and says plainly that reading is unavailable,
//    instead of offering a button that cannot work.
// 2. **Nothing is invented.** {@link normalizeOcrText} tidies what an engine
//    returned (line-break hyphenation, trailing spaces, empty-line runs) and
//    never adds, guesses or corrects a word. A page with no text produces no
//    text.
// 3. **The text is device-local.** It is derived from photos, and photos do
//    not sync — so this column is written by an UPDATE that names no other
//    column, emits no sync operation, and does not move `updated_at` (reading
//    a page is not an edit of the note). Derived data stays where it was
//    derived, like thumbnails.
//
// The accuracy tooling at the bottom is what decides whether any of this can be
// trusted: `scripts/ocr-report.mjs` prints its table, and a session that cannot
// run an engine reports "unmeasured" rather than a number nobody measured.

import type { BatchStatement, DataDriver } from "../data/driver.ts";
import { audioExtSqlList } from "./audio.ts";

/** What separates one page's text from the next inside `notes.ocr_text`. */
export const OCR_PAGE_SEPARATOR = "\n\n";

/** The id of the engine that cannot read anything. Shared with the UI. */
export const NO_OCR_ENGINE_ID = "none";

/** The id the Windows built-in reader reports (`src-tauri/src/ocr.rs`). */
export const WINDOWS_OCR_ENGINE_ID = "windows-ocr";

/** One page handed to an engine: the stored bytes and the format they are in. */
export interface OcrPageInput {
  bytes: Uint8Array;
  /** A file extension without the dot, as the gallery stores it. */
  ext: string;
}

/** What an engine read from one page. */
export interface OcrRead {
  /** The words it recognized, in reading order, unnormalized. */
  text: string;
  /**
   * The engine's own mean confidence in 0..1, when it reports one. `null` is
   * "it does not say", which is not the same as zero and never suppresses a
   * result on its own.
   */
  confidence: number | null;
}

/**
 * The one thing an OCR implementation has to be.
 *
 * `langs` is what the engine can actually read, in its own codes — the report
 * compares it against what was asked for, so "Burmese is not read" is a fact
 * about the engine rather than a guess in a comment.
 */
export interface OcrEngine {
  readonly id: string;
  readonly langs: readonly string[];
  recognize(page: OcrPageInput): Promise<OcrRead>;
}

/** No engine is installed: reading is refused, not simulated (decision 1). */
export class OcrUnavailableError extends Error {
  constructor() {
    super(
      "no text reader is installed on this device, so nothing was read from the page",
    );
    this.name = "OcrUnavailableError";
  }
}

/** What the device reader reports about itself, before any page is read. */
export interface OcrPlatformStatus {
  engine: string;
  langs: string[];
}

/**
 * The engine for a device that reported a reader.
 *
 * A status with the refusing id, or with no languages, gets
 * {@link NO_OCR_ENGINE} — a reader that can read no language cannot read a
 * page, and pretending otherwise would offer a button that always fails.
 */
export function createDeviceOcrEngine(
  status: OcrPlatformStatus,
  recognize: (bytes: Uint8Array) => Promise<OcrRead>,
): OcrEngine {
  if (
    status.engine === NO_OCR_ENGINE_ID ||
    status.engine.trim().length === 0 ||
    status.langs.length === 0
  ) {
    return NO_OCR_ENGINE;
  }
  return {
    id: status.engine,
    langs: [...status.langs],
    recognize: (page) => recognize(page.bytes),
  };
}

/**
 * Ask the device which reader it has and return that engine.
 *
 * A driver without the OCR methods (a SQL-only test double) and a status call
 * that fails both resolve to {@link NO_OCR_ENGINE}: an unavailable reader is
 * reported as unavailable, never as an empty read. Availability is a question
 * for the device, not a list of platforms hardcoded here — the UI only sees
 * `isOcrAvailable`.
 */
export async function loadDeviceOcrEngine(driver: {
  ocrStatus?: () => Promise<OcrPlatformStatus>;
  ocrRecognize?: (bytes: Uint8Array) => Promise<OcrRead>;
}): Promise<OcrEngine> {
  const status = driver.ocrStatus;
  const recognize = driver.ocrRecognize;
  if (status === undefined || recognize === undefined) {
    return NO_OCR_ENGINE;
  }
  try {
    return createDeviceOcrEngine(await status(), recognize);
  } catch {
    return NO_OCR_ENGINE;
  }
}

/** The engine that refuses every page, with the reason in {@link OcrUnavailableError}. */
export const NO_OCR_ENGINE: OcrEngine = {
  id: NO_OCR_ENGINE_ID,
  langs: [],
  async recognize(): Promise<OcrRead> {
    throw new OcrUnavailableError();
  },
};

/** True when `engine` can read at least one page. */
export function isOcrAvailable(engine: OcrEngine): boolean {
  return engine.id !== NO_OCR_ENGINE_ID;
}

/**
 * Tidy an engine's own output. Never adds or corrects a word (decision 2).
 *
 * Four edits, each one undoing a known artifact of line-based recognition:
 *
 * * `\r\n`/`\r` become `\n`, so a page read on Windows compares and indexes
 *   the same way as one read anywhere else;
 * * a hyphen at the end of a line that continues a lowercase word is joined —
 *   `super-\nmarket` is one word on the page, and leaving the hyphen would
 *   index two words that the page does not contain. Only lowercase on both
 *   sides, so a genuine `CO-OP` line break keeps its hyphen;
 * * trailing whitespace goes, because engines pad to their own line width;
 * * runs of blank lines collapse to one, which is what a paragraph break looks
 *   like once the paddings are gone.
 */
export function normalizeOcrText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/([a-z])-\n([a-z])/g, "$1$2")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** What reading a whole document produced. */
export interface OcrDocumentText {
  /** The pages' text, joined by {@link OCR_PAGE_SEPARATOR}; `""` if none. */
  text: string;
  /** Pages an engine answered for. */
  readPages: number;
  /** Pages it answered with nothing usable — a blank side, a photo of a wall. */
  blankPages: number;
}

/**
 * Read every page of one document, in order, one page at a time.
 *
 * Sequential rather than parallel on purpose: recognition is CPU-bound, so
 * running a phone's four cores at it makes the whole document finish later and
 * the app stop responding meanwhile. A page that reads as nothing is counted,
 * not faked with a placeholder — "this page had no words" is information, and
 * an invented line would be the one thing this module refuses to do.
 *
 * Any engine failure propagates: a document half-read is not a document read,
 * and the caller decides whether to keep what it has.
 */
export async function readDocumentText(
  engine: OcrEngine,
  pages: OcrPageInput[],
): Promise<OcrDocumentText> {
  const texts: string[] = [];
  let blankPages = 0;
  for (const page of pages) {
    const read = await engine.recognize(page);
    const text = normalizeOcrText(read.text);
    if (text.length === 0) {
      blankPages += 1;
      continue;
    }
    texts.push(text);
  }
  return {
    text: texts.join(OCR_PAGE_SEPARATOR),
    readPages: texts.length,
    blankPages,
  };
}

/**
 * Where a note's page text is kept, and the only statements that touch it.
 *
 * `write` names no other column and no sync operation (decision 3): the text is
 * derived from photos, which do not travel, so sending it to a peer would be
 * sending a fact the peer cannot check or use.
 */
export function createDocumentTextRepo(driver: DataDriver) {
  return {
    /** The note's page text, or `null` when that note no longer exists. */
    async read(noteId: number): Promise<string | null> {
      const rows = await driver.query<{ ocr_text: string }>(
        "SELECT ocr_text FROM notes WHERE id = ?",
        [noteId],
      );
      return rows[0] === undefined ? null : rows[0].ocr_text;
    },

    async write(noteId: number, text: string): Promise<void> {
      await driver.execute("UPDATE notes SET ocr_text = ? WHERE id = ?", [
        text,
        noteId,
      ]);
    },

    /** Drop a note's page text — when its pages are removed, say. */
    async clear(noteId: number): Promise<void> {
      await driver.execute("UPDATE notes SET ocr_text = '' WHERE id = ?", [
        noteId,
      ]);
    },
  };
}

/**
 * Clear the page text of every note that holds a photo as a page.
 *
 * The text is derived from the pages, so a word that was only on a removed
 * page must not stay searchable. The statement runs in the same batch as the
 * removal (`src/lib/gallery.ts`), so the link and the text can never be left
 * disagreeing. Only a note's IMAGE link is a page: a voice clip is a
 * `photo_refs` row on a note too (`lib/audio.ts`), and removing a clip must
 * not wipe page text.
 */
function clearPageTextBy(
  column: "r.id" | "r.photo_id",
  id: number,
): BatchStatement[] {
  return [
    {
      sql: `UPDATE notes SET ocr_text = ''
             WHERE id IN (
               SELECT r.entity_id FROM photo_refs r
               JOIN photos p ON p.id = r.photo_id
               WHERE ${column} = ? AND r.entity_type = 'note'
                 AND p.ext NOT IN (${audioExtSqlList()})
             )`,
      params: [id],
    },
  ];
}

/** Clear the page text of the note a page link belongs to. */
export function clearPageTextForRefStatements(refId: number): BatchStatement[] {
  return clearPageTextBy("r.id", refId);
}

/** Clear the page text of every note that holds this photo as a page. */
export function clearPageTextForPhotoStatements(
  photoId: number,
): BatchStatement[] {
  return clearPageTextBy("r.photo_id", photoId);
}

// -- Accuracy ---------------------------------------------------------------
//
// The report a batch must be able to defend: for each sample, how much of the
// page's own text came back. Character accuracy is the harsh number (one wrong
// digit in a total is a wrong total); word accuracy is the friendly one (a
// receipt still reads). Both are 0..1, computed over the text as normalized,
// so whitespace differences from the engine do not count as errors.

/** Levenshtein distance over code points — two-row, so memory is O(min(a,b)). */
export function editDistance(a: string, b: string): number {
  return distanceOver(Array.from(a), Array.from(b));
}

/**
 * The same distance over any two sequences of tokens: code points for
 * {@link editDistance}, whole words for {@link wordAccuracy}.
 */
function distanceOver(left: string[], right: string[]): number {
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const substitution =
        (previous[j - 1] ?? 0) + (left[i - 1] === right[j - 1] ? 0 : 1);
      const deletion = (previous[j] ?? 0) + 1;
      const insertion = (current[j - 1] ?? 0) + 1;
      current[j] = Math.min(substitution, deletion, insertion);
    }
    previous = current;
  }
  return previous[right.length] ?? 0;
}

/** 1 − (edits ÷ the longer text's length); `1` when both are empty. */
export function characterAccuracy(truth: string, hypothesis: string): number {
  const longest = Math.max(
    Array.from(truth).length,
    Array.from(hypothesis).length,
  );
  if (longest === 0) return 1;
  return 1 - editDistance(truth, hypothesis) / longest;
}

/**
 * Word accuracy: how many of the page's words came back, in order.
 *
 * Word-level Levenshtein over the whitespace split, so a transposed line costs
 * two words rather than every character after it.
 */
export function wordAccuracy(truth: string, hypothesis: string): number {
  const left = words(truth);
  const right = words(hypothesis);
  const longest = Math.max(left.length, right.length);
  if (longest === 0) return 1;
  return 1 - distanceOver(left, right) / longest;
}

function words(text: string): string[] {
  const trimmed = text.trim();
  return trimmed.length === 0 ? [] : trimmed.split(/\s+/);
}

/** One page's ground truth and what the engine answered. */
export interface AccuracySample {
  /** The sample's name, as the report lists it (file name is fine). */
  name: string;
  /** What the page actually says, typed by hand. */
  truth: string;
  /** What the engine returned, already normalized. */
  hypothesis: string;
}

/** One row of the report. */
export interface AccuracyRow {
  name: string;
  characters: number;
  words: number;
}

export function accuracyRow(sample: AccuracySample): AccuracyRow {
  return {
    name: sample.name,
    characters: characterAccuracy(sample.truth, sample.hypothesis),
    words: wordAccuracy(sample.truth, sample.hypothesis),
  };
}

/** A percentage with one decimal, the way the report prints it. */
export function percent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

/**
 * The report table, in Markdown.
 *
 * Numbers only. A sample the engine never ran on is absent from the table
 * rather than listed as 0%, because "we could not measure" and "it read nothing
 * correctly" are different findings and only one of them is a measurement.
 */
export function accuracyTable(rows: AccuracyRow[]): string {
  const lines = [
    "| sample | characters | words |",
    "| --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${row.name} | ${percent(row.characters)} | ${percent(row.words)} |`,
    ),
  ];
  return lines.join("\n");
}
