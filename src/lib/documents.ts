// Documents: a note that carries pages.
//
// There is no document TABLE, and that is the design. A page is a photo in the
// existing library, linked to the note it belongs to (`photo_refs`), so every
// guarantee the gallery already has — content-addressed bytes, one row per
// distinct picture, the Trash holding a link with its entity, the 25 MiB
// per-file ceiling — arrives with it for free. What this module adds is the
// document-level arithmetic and the ordering rule:
//
// * **Page order is attach order.** `photo_refs` already orders by its own id,
//   which is the order the pages were scanned or picked. Nothing writes a
//   `sort_order`: a second column could disagree with the links, and the page
//   the user sees first would then depend on which query ran.
// * **The photo budget is one number for the whole library** (112 MiB), because
//   pages live in the same table as every other photo. The budget is reported
//   and, when it is reached, said plainly — it does not refuse the save: the
//   honest limit on a single page is the 25 MiB per-file ceiling the save path
//   already enforces, and a document that silently half-imported because a
//   running total crossed a line would be worse than a warning.
//
// What this build does NOT do, stated rather than implied: desktop import is
// images only — a PDF is not rasterized, because that needs a rendering library
// with a parser and a font stack (a new dependency and a large one) and the
// batch may not add one. Phone capture is the platform's own file picker
// (`input capture`), which opens the camera on a phone and a file dialog on a
// desk; edge detection and straightening are not implemented on either, and the
// UI does not pretend otherwise.

import type { DataDriver } from "../data/driver.ts";
import { audioExtSqlList } from "./audio.ts";
import { assertPickablePhotoSize } from "./gallery.ts";

/** The whole photo library's ceiling, pages included (112 MiB). */
export const PHOTO_BUDGET_BYTES = 112 * 1024 * 1024;

/** What a page picker accepts. Images only — a PDF is not rasterized. */
export const PAGE_ACCEPT = "image/*";

/** The library's size, and what is left of the budget. */
export interface PhotoBudget {
  usedBytes: number;
  limitBytes: number;
  remainingBytes: number;
  /** True once the library has reached the ceiling. A warning, not a lock. */
  exhausted: boolean;
}

/** Whole MiB with one decimal, the way the budget line prints it. */
export function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * The budget after adding `incomingBytes`, computed rather than queried.
 *
 * Pure, so the arithmetic is testable without a database, and used by both the
 * pre-add check and the card's own line — one rule, one place.
 */
export function budgetAfter(
  usedBytes: number,
  incomingBytes: number,
  limitBytes: number = PHOTO_BUDGET_BYTES,
): PhotoBudget {
  const next = Math.max(0, usedBytes) + Math.max(0, incomingBytes);
  return {
    usedBytes: next,
    limitBytes,
    remainingBytes: Math.max(0, limitBytes - next),
    exhausted: next >= limitBytes,
  };
}

/**
 * Refuse a page the single-file ceiling would refuse anyway (I2), before the
 * bytes are read. The budget itself only warns (see the header).
 */
export function assertPageSize(byteLength: number): void {
  assertPickablePhotoSize(byteLength);
}

/** `SUM(photos.size_bytes)` — every photo, not only document pages. */
export const PHOTO_USAGE_SQL =
  "SELECT COALESCE(SUM(size_bytes), 0) AS used FROM photos";

export interface DocumentPage {
  photoId: number;
  /** 1-based position in the document, in the order the pages were attached. */
  page: number;
}

/**
 * Order pages by the link that made them, numbering them from one.
 *
 * Takes rows already read in attach order (`listPages`), so the numbering and
 * the query cannot disagree about which page is first.
 */
export function numberPages(photoIds: number[]): DocumentPage[] {
  return photoIds.map((photoId, index) => ({ photoId, page: index + 1 }));
}

export function createDocumentsRepo(driver: DataDriver) {
  return {
    /** The library's size against the budget. */
    async budget(): Promise<PhotoBudget> {
      const rows = await driver.query<{ used: number }>(PHOTO_USAGE_SQL);
      const used = Number(rows[0]?.used ?? 0);
      return budgetAfter(used, 0);
    },

    /**
     * A document's pages, in attach order.
     *
     * `r.id` is the link's id: the page that was added first has a smaller
     * one, which is the whole ordering rule. Ordered in SQL rather than in
     * the caller so a page list can never arrive shuffled.
     */
    async listPages(noteId: number): Promise<number[]> {
      const rows = await driver.query<{ photo_id: number }>(
        `SELECT r.photo_id FROM photo_refs r
         JOIN photos p ON p.id = r.photo_id
         WHERE r.entity_type = 'note' AND r.entity_id = ?
           AND p.ext NOT IN (${audioExtSqlList()})
         ORDER BY r.id`,
        [noteId],
      );
      return rows.map((row) => Number(row.photo_id));
    },

    /**
     * One page's stored bytes and format, by photo id.
     *
     * The format rides along because a reader is told what it is looking at —
     * an engine seam that had to guess would be guessing about the user's
     * own file.
     */
    async readPage(
      photoId: number,
    ): Promise<{ bytes: Uint8Array; ext: string } | undefined> {
      const rows = await driver.query<{ rel_path: string; ext: string }>(
        "SELECT rel_path, ext FROM photos WHERE id = ?",
        [photoId],
      );
      const row = rows[0];
      if (row === undefined) return undefined;
      return { bytes: await driver.readPhoto(row.rel_path), ext: row.ext };
    },
  };
}
