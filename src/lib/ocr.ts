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
// 1. **The engine is a seam, not a dependency.** Recognizing text needs a
//    trained model (Tesseract and its language data, or a platform API), and
//    this build ships none: it is deliberately offline, and a language pack is
//    tens of megabytes of third-party data for a note app. So the seam is
//    small and total — {@link OcrEngine} — and its only implementation in this
//    build is {@link NO_OCR_ENGINE}, which refuses loudly rather than
//    returning an empty string that would read as "the page is blank". The UI
//    asks {@link isOcrAvailable} and says plainly that reading is unavailable,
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

import type { DataDriver } from "../data/driver.ts";

/** What separates one page's text from the next inside `notes.ocr_text`. */
export const OCR_PAGE_SEPARATOR = "\n\n";

/** The id of the engine that cannot read anything. Shared with the UI. */
export const NO_OCR_ENGINE_ID = "none";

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

/**
 * The build's engine.
 *
 * There is no second implementation here on purpose. A phone path (an OS text
 * API behind the Android bridge) and a desktop path (a Tesseract binary the
 * owner installs) are both real options, and both are a dependency decision the
 * owner has not made — so this returns the refusing engine and the UI tells the
 * truth. `ocr.test.ts` drives the real pipeline through a stub engine, which is
 * how the pipeline is tested without pretending an engine exists.
 */
export function activeOcrEngine(): OcrEngine {
  return NO_OCR_ENGINE;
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
