// A note's earlier versions — the last ten, kept where they were written.
//
// Two rules, both visible in the schema (v26) and both easy to get wrong:
//
// 1. **A version is a snapshot of what a reader sees**: title, content, tags,
//    as JSON. Nothing else travels: a pin or an archive is not something anyone
//    wants to undo, and a collection change is one tap away.
// 2. **History is device-local.** The table is not synced, and it is keyed by
//    the note's cross-device `uid` rather than by this device's row number, so
//    a restored note keeps its own history even though its id changed. A peer
//    never receives these rows: two devices merging each other's "last ten"
//    would show the phone's owner a history of typing they never did.
//
// The bound is ten (owner decision D2) and the oldest goes SILENTLY. A prompt
// asking permission to delete a version nobody asked to keep would be noise on
// every save; the count is stated once, in the history dialog's hint, and the
// pruning is one DELETE that the same statement writes as the snapshot.
//
// There is no history for a vault item, and none is possible: the vault stores
// ciphertext, so a "previous version" would be a previous blob of noise. The
// dialog says so rather than leaving an empty list to interpret.

import type { BatchStatement, DataDriver } from "../data/driver.ts";

/** How many versions of one note are kept (D2). The oldest is dropped. */
export const NOTE_VERSION_LIMIT = 10;

/** One stored version, as the table holds it. */
export interface NoteVersionRow {
  id: number;
  note_uid: string;
  snapshot: string;
  saved_at: string;
}

/** The fields a version restores. */
export interface NoteSnapshotFields {
  title: string;
  content: string;
  tags: string;
}

/** A version's row in the history list, with the snapshot already parsed. */
export interface NoteVersionSummary extends NoteVersionRow {
  fields: NoteSnapshotFields;
}

/**
 * The snapshot text for a note: exactly the three fields a version restores.
 *
 * Written through `JSON.stringify`, so the quotes and newlines of the user's
 * own writing are escaped by the runtime rather than by a hand-rolled encoder.
 */
export function versionSnapshot(note: {
  title: string;
  content: string;
  tags: string;
}): string {
  const fields: NoteSnapshotFields = {
    title: note.title,
    content: note.content,
    tags: note.tags,
  };
  return JSON.stringify(fields);
}

/**
 * Parse a stored snapshot, or `null` when it is not one of ours.
 *
 * The CHECK constraint already guarantees valid JSON, so this only has to be
 * defensive about SHAPE — a row written by a future build with a different
 * payload must not crash the dialog. A missing field reads as empty rather than
 * failing the whole list, because one unreadable version must not hide the
 * nine readable ones beside it.
 */
export function snapshotFields(raw: string): NoteSnapshotFields | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return {
    title: text(record.title),
    content: text(record.content),
    tags: text(record.tags),
  };
}

/** The INSERT for one version. Callers put it in the same batch as the save. */
export function versionInsertStatement(
  noteUid: string,
  snapshot: string,
  savedAt: string,
): BatchStatement {
  return {
    sql: "INSERT INTO note_versions (note_uid, snapshot, saved_at) VALUES (?, ?, ?)",
    params: [noteUid, snapshot, savedAt],
  };
}

/**
 * The DELETE that keeps the newest `keep` versions of one note.
 *
 * One statement, run in the same batch as the insert: `ORDER BY saved_at DESC,
 * id DESC` is the index's own order, so pruning walks exactly the rows the
 * history list would show. `id` breaks the tie because two saves can share a
 * second, and "the newest" must mean something even then.
 */
export function pruneStatements(
  noteUid: string,
  keep: number = NOTE_VERSION_LIMIT,
): BatchStatement[] {
  return [
    {
      sql: `DELETE FROM note_versions
            WHERE note_uid = ?
              AND id NOT IN (
                SELECT id FROM note_versions
                WHERE note_uid = ?
                ORDER BY saved_at DESC, id DESC
                LIMIT ?
              )`,
      params: [noteUid, noteUid, keep],
    },
  ];
}

/** The row a history list shows, in the order the dialog wants it. */
export const VERSION_LIST_SQL =
  "SELECT id, note_uid, snapshot, saved_at FROM note_versions WHERE note_uid = ? ORDER BY saved_at DESC, id DESC";

export function createNoteVersionsRepo(driver: DataDriver) {
  return {
    /** One note's versions, newest first, snapshots parsed. */
    async list(noteUid: string): Promise<NoteVersionSummary[]> {
      const rows = await driver.query<NoteVersionRow>(VERSION_LIST_SQL, [
        noteUid,
      ]);
      return rows.map((row) => ({
        ...row,
        fields: snapshotFields(row.snapshot) ?? {
          title: "",
          content: "",
          tags: "",
        },
      }));
    },

    /**
     * Every version of a note that is being deleted for good.
     *
     * Called by Trash's permanent delete: history of a note that no longer
     * exists is bytes nobody can reach, and the note's uid will never be the
     * same record again.
     */
    async forget(noteUid: string): Promise<void> {
      await driver.execute("DELETE FROM note_versions WHERE note_uid = ?", [
        noteUid,
      ]);
    },

    /** Drop one version — the dialog's own "forget this one". */
    async remove(id: number): Promise<void> {
      await driver.execute("DELETE FROM note_versions WHERE id = ?", [id]);
    },
  };
}
