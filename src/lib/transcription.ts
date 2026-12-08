// Words from a voice note, on this device only.
//
// A recording is kept with its note (`audio.ts`); what a person *said* is the
// part worth searching, so a transcript is derived text: it lives in the note's
// device-local text column (`notes.ocr_text`, schema v25) beside the words read
// off its pages, and in the same FTS index as the user's own typing. It is
// appended under its own heading rather than replacing the page text, so the two
// readers coexist; it emits no sync operation and does not move `updated_at`,
// because reading a clip is not an edit of the note.
//
// Three decisions are stated here rather than discovered later:
//
// 1. **The engine is a seam, not a dependency.** Turning speech into text needs
//    a trained model — a whisper.cpp-class engine and a 0.6–2.5 GB model — and
//    this build ships neither: it is offline by design, and a model that size is
//    a download the owner has not agreed to. So {@link TranscriptionEngine} is
//    the whole contract, its only implementation here is
//    {@link NO_TRANSCRIPTION_ENGINE}, and the UI asks
//    {@link isTranscriptionAvailable} and says plainly that nothing transcribes
//    rather than offering a button that cannot work.
// 2. **No language is claimed.** The Batch 7 report
//    (`scripts/transcription-report.mjs`) is UNMEASURED on this machine, and
//    owner decision D1 is recorded from that report: neither English nor Burmese
//    is promised, and Burmese is not "best effort" either — there is nothing yet
//    that could be. The copy says "no speech reader is installed", which is true
//    in both languages.
// 3. **Nothing is invented.** {@link normalizeTranscript} tidies what an engine
//    returned and never adds a word; an empty answer is an empty answer.
//
// The measurement helpers are the page reader's own (`wordAccuracy` in
// `ocr.ts`), so the two reports describe accuracy in the same units.

import type { DataDriver } from "../data/driver.ts";

/** The id of the engine that hears nothing. Shared with the UI. */
export const NO_TRANSCRIPTION_ENGINE_ID = "none";

/** One clip handed to an engine: the stored bytes and the format they are in. */
export interface TranscriptionInput {
  bytes: Uint8Array;
  /** A file extension without the dot, as the audio store keeps it. */
  ext: string;
}

/** What an engine heard. */
export interface TranscriptionRead {
  /** The words, in order, unnormalized. */
  text: string;
  /**
   * The engine's own mean confidence in 0..1, when it reports one. `null` is
   * "it does not say", which is not the same as zero.
   */
  confidence: number | null;
}

/** The one thing a speech implementation has to be. */
export interface TranscriptionEngine {
  readonly id: string;
  /** What it can actually hear, in its own codes — the report compares against
   * this, so "Burmese is not heard" is a fact about the engine. */
  readonly langs: readonly string[];
  transcribe(input: TranscriptionInput): Promise<TranscriptionRead>;
}

/** No engine is installed: transcribing is refused, not simulated. */
export class TranscriptionUnavailableError extends Error {
  constructor() {
    super("no speech reader is installed on this device, so nothing was heard");
    this.name = "TranscriptionUnavailableError";
  }
}

/**
 * The build's engine.
 *
 * There is no second implementation on purpose. A phone path (the OS speech
 * API) and a desktop path (a whisper.cpp build the owner installs) are both
 * real options, and both are a dependency decision the owner has not made — so
 * this returns the refusing engine and the UI tells the truth. The tests drive
 * the real pipeline through a stub engine, which is how it is tested without
 * pretending an engine exists.
 */
export function activeTranscriptionEngine(): TranscriptionEngine {
  return NO_TRANSCRIPTION_ENGINE;
}

/** The engine that refuses every clip. */
export const NO_TRANSCRIPTION_ENGINE: TranscriptionEngine = {
  id: NO_TRANSCRIPTION_ENGINE_ID,
  langs: [],
  async transcribe(): Promise<TranscriptionRead> {
    throw new TranscriptionUnavailableError();
  },
};

/** True when `engine` can hear at least one clip. */
export function isTranscriptionAvailable(engine: TranscriptionEngine): boolean {
  return engine.id !== NO_TRANSCRIPTION_ENGINE_ID;
}

/**
 * Tidy an engine's output. Never adds or corrects a word.
 *
 * Line endings normalize, runs of spaces collapse, and surrounding whitespace
 * goes — the same three edits a caption needs before it is stored. Nothing else:
 * a word the engine was unsure of stays exactly as it was heard.
 */
export function normalizeTranscript(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** What separates one reader's block from the next inside the note's text. */
export const TRANSCRIPT_BLOCK_SEPARATOR = "\n\n";

/**
 * The block a transcript becomes inside the note's derived text.
 *
 * The heading is passed in, not baked in: it is the user's sentence in the
 * user's language, and this module cannot read the catalogue.
 */
export function transcriptBlock(text: string, heading: string): string {
  const body = normalizeTranscript(text);
  if (body.length === 0) return "";
  const title = heading.trim();
  return title.length === 0
    ? body
    : `${title}${TRANSCRIPT_BLOCK_SEPARATOR}${body}`;
}

/**
 * Append a transcript to whatever the note's text already holds.
 *
 * Appending rather than replacing is the point: page text read earlier must not
 * disappear because a clip was transcribed. An empty transcript changes nothing,
 * so a clip that heard no words leaves the stored text exactly as it was.
 */
export function appendTranscript(
  existing: string,
  text: string,
  heading: string,
): string {
  const block = transcriptBlock(text, heading);
  if (block.length === 0) return existing;
  const before = existing.trim();
  if (before.length === 0) return block;
  return `${before}${TRANSCRIPT_BLOCK_SEPARATOR}${block}`;
}

/**
 * Where a note's derived text lives, and the two statements that touch it.
 *
 * `append` is one UPDATE that names the text column and nothing else: no sync
 * operation, and `updated_at` does not move — a transcript is derived from a
 * recording, exactly as page text is derived from a photo, and both stay where
 * they were derived. The joined text is a bound parameter, never interpolated.
 */
export function createTranscriptionRepo(driver: DataDriver) {
  return {
    /** The note's derived text, or `null` when the note no longer exists. */
    async read(noteId: number): Promise<string | null> {
      const rows = await driver.query<{ ocr_text: string }>(
        "SELECT ocr_text FROM notes WHERE id = ?",
        [noteId],
      );
      return rows[0] === undefined ? null : rows[0].ocr_text;
    },

    /**
     * Add one transcript block to the note's text.
     *
     * Returns the text as stored, so a caller can show exactly what was kept
     * rather than what it meant to keep. Reading and writing are two statements
     * — the read is the note's current text, and the update is guarded on the
     * note still existing, so a delete between them writes nothing.
     */
    async append(
      noteId: number,
      text: string,
      heading: string,
    ): Promise<string> {
      const rows = await driver.query<{ ocr_text: string }>(
        "SELECT ocr_text FROM notes WHERE id = ?",
        [noteId],
      );
      const row = rows[0];
      // A note that is gone stores nothing, and the caller must not be told it
      // did: an UPDATE that matches no row would otherwise look like success.
      if (row === undefined) return "";
      const current = row.ocr_text;
      const next = appendTranscript(current, text, heading);
      if (next === current || next.length === 0) return current;
      const outcome = await driver.execute(
        "UPDATE notes SET ocr_text = ? WHERE id = ?",
        [next, noteId],
      );
      return Number(outcome.rowsAffected) === 0 ? "" : next;
    },
  };
}

/**
 * Transcribe one clip and return the words that are worth storing.
 *
 * Normalized before it is returned, so every caller stores the same text the
 * report measured. An engine failure propagates: a clip half-heard is not a
 * transcript, and the caller decides whether to keep anything.
 */
export async function transcribeClip(
  engine: TranscriptionEngine,
  input: TranscriptionInput,
): Promise<string> {
  const read = await engine.transcribe(input);
  return normalizeTranscript(read.text);
}
