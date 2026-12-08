// A voice note as a capture: the same inbox, one more door.
//
// Batch 2 gave the app one inbox with three doors — the memo box, the share
// sheet, the shortcut — and one conversion path that is idempotent in the
// database (`inbox.ts`). A recording joins them without a second mechanism:
// its **words** become the capture's text (a transcript when one exists, and a
// plain sentence that the sound is with its note when one does not), and the
// capture converts exactly like any other — to a note, a task or today's
// journal entry, through `inboxRepo.convert`.
//
// The sound itself does NOT travel through the inbox, and that is deliberate:
// an inbox row holds a string. The clip stays where it was recorded, attached
// to its note, and a conversion to a note re-attaches it to the note the
// capture created, in one batch of `INSERT OR IGNORE`s (the refs' unique index
// makes a retry a no-op). A retry therefore cannot duplicate the link, and a
// failure leaves the clip in the library rather than losing the sound.
//
// Nothing here invents words: with no speech reader installed the capture says
// what it is, and the recording is still playable in its note.

import type { BatchStatement, DataDriver } from "../data/driver.ts";
import { normalizeTranscript } from "./transcription.ts";

/** What a conversion produced, plus the clips it re-attached. */
export interface VoiceCapture {
  /** The inbox row this recording became. */
  inboxId: number;
  /** The photo ids of the clips the capture carries. */
  clipPhotoIds: number[];
}

/**
 * The capture's text: what was heard, or a sentence saying what this is.
 *
 * `fallback` comes from the catalogue (this module cannot read it), so the
 * sentence is in the user's language. Neither being present is a bug in the
 * caller — an empty capture is refused by `inboxRepo.create` anyway — so the
 * fallback is used as given.
 */
export function voiceCaptureBody(transcript: string, fallback: string): string {
  const heard = normalizeTranscript(transcript);
  return heard.length > 0 ? heard : fallback.trim();
}

/**
 * The statements that attach clips to a note, idempotently.
 *
 * `INSERT OR IGNORE` against `photo_refs`' unique index
 * `(photo_id, entity_type, entity_id)`: a second conversion of the same capture
 * re-runs these and changes nothing, which is what makes the retry safe.
 */
export function attachVoiceToNoteStatements(
  photoIds: readonly number[],
  noteId: number,
): BatchStatement[] {
  return photoIds.map((photoId) => ({
    sql: "INSERT OR IGNORE INTO photo_refs (photo_id, entity_type, entity_id) VALUES (?, 'note', ?)",
    params: [photoId, noteId],
  }));
}

/** Attach clips to a note in one batch (nothing, for an empty list). */
export async function attachVoiceToNote(
  driver: DataDriver,
  photoIds: readonly number[],
  noteId: number,
): Promise<void> {
  const statements = attachVoiceToNoteStatements(photoIds, noteId);
  if (statements.length === 0) return;
  await driver.batch(statements);
}

/** The narrow inbox contract this module needs — a repo, or a test's stub. */
export interface InboxWriter {
  create(body: string): Promise<number>;
  convert(id: number, target: "note"): Promise<{ type: string; id: number }>;
}

/**
 * Make a recording a capture.
 *
 * The words are the item's text, so the inbox shows something a person can
 * read and triage; the recording is not duplicated into it.
 */
export async function voiceCaptureToInbox(
  inbox: Pick<InboxWriter, "create">,
  clipPhotoIds: readonly number[],
  input: { transcript: string; fallback: string },
): Promise<VoiceCapture> {
  const body = voiceCaptureBody(input.transcript, input.fallback);
  const inboxId = await inbox.create(body);
  return { inboxId, clipPhotoIds: [...clipPhotoIds] };
}

/**
 * Convert a voice capture, then attach its clips to the note it became.
 *
 * Two steps, in this order, because the note's id does not exist until the
 * conversion commits — and the conversion is the app's one atomic claim, which
 * this module must not re-implement. If the second step fails, the capture is
 * still converted and the clips are still in the library: nothing is lost, the
 * caller reports the link failure, and a retry of the link is safe.
 */
export async function convertVoiceCapture(
  driver: DataDriver,
  inbox: InboxWriter,
  capture: VoiceCapture,
): Promise<{ type: string; id: number }> {
  const target = await inbox.convert(capture.inboxId, "note");
  if (target.type === "note") {
    await attachVoiceToNote(driver, capture.clipPhotoIds, target.id);
  }
  return target;
}
