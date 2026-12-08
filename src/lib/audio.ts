// Voice notes: recorded audio kept with a note, on this device.
//
// There is no audio TABLE and no second storage tree, and that is the design.
// A clip is saved through the gallery's own content-addressed store — the same
// `photos` row, the same sha256 filename, the same `photo_refs` link a page
// photo uses — and distinguished only by its extension. Everything that already
// holds for a photo therefore holds for a clip: identical bytes dedupe, the
// Trash keeps a link with its note, a backup carries the bytes, and **the 112
// MiB budget covers it**, because the budget is `SUM(photos.size_bytes)` and a
// clip is a row in that table (owner decision D2: one budget, one rule).
//
// What that costs: the two surfaces that show *pictures* must exclude audio.
// {@link AUDIO_EXTENSIONS} is the one list, and `gallery.listPhotos` and
// `documents.listPages` both skip it — so a voice note never appears as a page
// of a document or as a broken tile in the gallery.
//
// Recording is a webview capability, not a native one: `MediaRecorder` exists in
// both shipped webviews, so the same code records on the desktop and on the
// phone. On the phone the app declares `RECORD_AUDIO` (+ `MODIFY_AUDIO_SETTINGS`,
// which Tauri's generated chrome client requests in the same batch), and the
// system asks the first time a recording starts; a refusal — the dialog denied,
// or the permission switched off in Settings — reaches this module as a rejected
// `getUserMedia`, and the card says the device did not allow the microphone
// rather than failing silently. Nothing is ever uploaded: the bytes go to the
// app's own folder.

import type { DataDriver } from "../data/driver.ts";
import type { createGalleryRepo } from "./gallery.ts";

/**
 * The extensions a clip can have, in the order the recorder prefers them.
 *
 * `m4a`/`mp4` first: Android's encoder writes AAC in an MP4 container, which is
 * the smallest and most widely playable; WebView2 usually offers `webm`/Opus.
 * The list is closed on purpose — `isAudioExt` is what keeps a picture and a
 * clip apart, so it must not be a guess about arbitrary file names.
 */
export const AUDIO_EXTENSIONS = [
  "m4a",
  "mp4",
  "aac",
  "opus",
  "webm",
  "ogg",
] as const;

export type AudioExt = (typeof AUDIO_EXTENSIONS)[number];

/** True when a `photos.ext` value is a clip rather than a picture. */
export function isAudioExt(ext: string): boolean {
  return (AUDIO_EXTENSIONS as readonly string[]).includes(ext.toLowerCase());
}

/** The SQL list of audio extensions, quoted for an `IN (...)` clause. */
export function audioExtSqlList(): string {
  return AUDIO_EXTENSIONS.map((ext) => `'${ext}'`).join(", ");
}

/**
 * What a stored clip's bytes are, for an `<audio>` element or a Blob.
 *
 * Every extension here maps to an audio MIME type; `mp4`/`m4a` are the same
 * container, which is why both answer `audio/mp4`.
 */
export function audioMimeType(ext: string): string {
  switch (ext.toLowerCase()) {
    case "m4a":
    case "mp4":
    case "aac":
      return "audio/mp4";
    case "webm":
      return "audio/webm";
    case "ogg":
    case "opus":
      return "audio/ogg";
    default:
      return "application/octet-stream";
  }
}

/**
 * The extension for a MIME type the recorder reported, or `null`.
 *
 * Read from the recorder rather than assumed: a phone that encodes Opus into
 * WebM and one that writes AAC into MP4 both say so, and the stored extension
 * must be the one that describes the bytes.
 */
export function extForAudioMime(mime: string): AudioExt | null {
  const base = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (base) {
    case "audio/mp4":
    case "audio/m4a":
    case "audio/x-m4a":
    case "audio/aac":
      return "m4a";
    case "audio/webm":
      return "webm";
    case "audio/ogg":
      return "ogg";
    case "audio/opus":
      return "opus";
    default:
      return null;
  }
}

/** One candidate the recorder is asked about, in preference order. */
export interface RecorderFormat {
  mime: string;
  ext: AudioExt;
}

/**
 * The formats to offer `MediaRecorder.isTypeSupported`, best first.
 *
 * Kept as data so the choice is testable without a browser: `pickRecorderFormat`
 * takes the predicate, and the test supplies its own answer.
 */
export const RECORDER_FORMATS: RecorderFormat[] = [
  { mime: "audio/mp4", ext: "m4a" },
  { mime: "audio/webm;codecs=opus", ext: "webm" },
  { mime: "audio/webm", ext: "webm" },
  { mime: "audio/ogg;codecs=opus", ext: "ogg" },
];

/**
 * The first format this browser can record, or `null` when it supports none of
 * them.
 *
 * `null` is not "use the default": a recorder with no known container would
 * write bytes whose extension nobody could name, and the stored clip would then
 * be unplayable in the app that recorded it.
 */
export function pickRecorderFormat(
  isSupported: (mime: string) => boolean,
): RecorderFormat | null {
  for (const format of RECORDER_FORMATS) {
    if (isSupported(format.mime)) return format;
  }
  return null;
}

/** One stored clip, as the note's card lists it. */
export interface AudioClip {
  photoId: number;
  relPath: string;
  ext: string;
  sizeBytes: number;
  createdAt: string;
}

/**
 * The clips a note holds, in the order they were attached.
 *
 * `r.id` is the link's id, so a clip's position is the order it was recorded —
 * the same rule pages follow. Ordered in SQL so a list can never arrive
 * shuffled.
 */
export function noteClipsSql(): string {
  return `SELECT p.id AS photo_id, p.rel_path, p.ext, p.size_bytes, p.created_at
          FROM photo_refs r
          JOIN photos p ON p.id = r.photo_id
          WHERE r.entity_type = 'note' AND r.entity_id = ?
            AND p.ext IN (${audioExtSqlList()})
          ORDER BY r.id`;
}

/** A refusal the caller renders in the user's language. */
export class AudioError extends Error {
  readonly code: "notAudio" | "unsupported";
  constructor(code: "notAudio" | "unsupported", message: string) {
    super(message);
    this.name = "AudioError";
    this.code = code;
  }
}

/**
 * The clip store, over the gallery's own save/link/delete.
 *
 * The gallery is passed in rather than built here on purpose: `gallery.ts`
 * imports this module's extension list (so its grid can skip a clip), and a
 * second import back would make the pair circular for no gain. The composition
 * root in `data/app.ts` owns the one gallery and hands it over.
 */
export function createAudioRepo(
  driver: DataDriver,
  gallery: ReturnType<typeof createGalleryRepo>,
) {
  return {
    /**
     * Store one recording and link it to its note.
     *
     * The bytes go through the gallery's save, so the clip is content-addressed
     * and deduplicated like every other file, and the link is the ordinary
     * `photo_refs` row. Linking the same clip twice is absorbed by the unique
     * index (the gallery's `addRef` already treats it as the state the caller
     * asked for).
     */
    async saveNoteClip(
      noteId: number,
      bytes: Uint8Array,
      ext: string,
    ): Promise<number> {
      const lower = ext.toLowerCase();
      if (!isAudioExt(lower)) {
        throw new AudioError(
          "notAudio",
          `"${ext}" is not an audio format this app stores`,
        );
      }
      const photoId = await gallery.savePhoto({ bytes, ext: lower });
      await gallery.addRef(photoId, "note", noteId);
      return photoId;
    },

    async listNoteClips(noteId: number): Promise<AudioClip[]> {
      const rows = await driver.query<{
        photo_id: number;
        rel_path: string;
        ext: string;
        size_bytes: number;
        created_at: string;
      }>(noteClipsSql(), [noteId]);
      return rows.map((row) => ({
        photoId: Number(row.photo_id),
        relPath: row.rel_path,
        ext: row.ext,
        sizeBytes: Number(row.size_bytes),
        createdAt: row.created_at,
      }));
    },

    /** The clip's bytes, for playback. */
    readClip(clip: AudioClip): Promise<Uint8Array> {
      return driver.readPhoto(clip.relPath);
    },

    /**
     * Delete a clip: the file, the `photos` row, every link to it.
     *
     * The gallery owns that sequence (including the Trash guard and the
     * pending-cleanup record), so this is a call rather than a second copy of
     * it: one delete path, one set of rules.
     */
    async deleteClip(clip: AudioClip): Promise<void> {
      await gallery.deletePhoto(clip.photoId);
    },
  };
}
