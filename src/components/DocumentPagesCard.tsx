// A note's pages: the photos of its paper, and the text read from them.
//
// This is the whole document surface, and it appears on every note so that a
// plain note can BECOME a document — a card that only rendered once a page
// existed could never be used to add the first one.
//
// What it does, in the order it does it:
//
// * **Pages.** `Add pages` is the platform's own picker (`input capture`): a
//   phone opens its camera, a desk opens a file dialog. Pages are attached in
//   the order they are chosen and read back in that order (`documents.ts`),
//   because the link's id is the order.
// * **The budget.** Every page is a photo, so it counts against the same
//   112 MiB the gallery does. The line says what is used; nothing refuses a
//   save because a running total crossed the line (the per-file ceiling is the
//   real limit, and it is checked before the bytes are read).
// * **The text.** Read from the pages on this computer only, found by search,
//   never uploaded. With no reader installed the card says exactly that and
//   offers no button — `lib/ocr.ts` decides, not this file.
//
// Straightening, edge detection and PDF import are NOT here, and the hint says
// so in the user's own words rather than leaving the gap to be discovered.

import { useCallback, useEffect, useState } from "react";
import {
  documentsRepo,
  documentTextRepo,
  galleryRepo,
  loadOcrEngine,
} from "../data/app.ts";
import {
  assertPageSize,
  mib,
  PAGE_ACCEPT,
  type PhotoBudget,
} from "../lib/documents.ts";
import { errText } from "../lib/errors.ts";
import { photoExtFromName } from "../lib/gallery.ts";
import {
  isOcrAvailable,
  NO_OCR_ENGINE,
  type OcrEngine,
  type OcrPageInput,
  readDocumentText,
} from "../lib/ocr.ts";
import { HelpTip } from "./HelpTip.tsx";
import { IconPlus } from "./icons.tsx";
import { RedactPageDialog } from "./RedactPageDialog.tsx";
import { useT } from "./useTranslation.ts";

export function DocumentPagesCard({ noteId }: { noteId: number }) {
  const t = useT();
  const [pages, setPages] = useState<number[]>([]);
  const [budget, setBudget] = useState<PhotoBudget | null>(null);
  const [text, setText] = useState("");
  const [blankPages, setBlankPages] = useState(0);
  const [open, setOpen] = useState(false);
  const [chosenPage, setChosenPage] = useState<number | null>(null);
  const [redactPage, setRedactPage] = useState<number | null>(null);
  const [adding, setAdding] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [engine, setEngine] = useState<OcrEngine>(NO_OCR_ENGINE);

  const load = useCallback(async () => {
    try {
      const [pageIds, usage, stored] = await Promise.all([
        documentsRepo.listPages(noteId),
        documentsRepo.budget(),
        documentTextRepo.read(noteId),
      ]);
      setPages(pageIds);
      setBudget(usage);
      setText(stored ?? "");
      setError(null);
    } catch (cause) {
      setError(errText(cause));
    }
  }, [noteId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Ask the device for its reader once; until the answer arrives, and on a
  // device with none, the engine is the refusing one and no button is shown.
  useEffect(() => {
    let cancelled = false;
    void loadOcrEngine().then((resolved) => {
      if (!cancelled) setEngine(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const readerAvailable = isOcrAvailable(engine);

  /**
   * Add the chosen pages, in order, one at a time.
   *
   * Sequential rather than parallel: the attach order IS the page order, and
   * two saves in flight together would make it depend on which finished first.
   */
  const addPages = async (fileList: FileList | null) => {
    if (fileList === null || fileList.length === 0 || adding) return;
    setAdding(true);
    setError(null);
    try {
      for (const file of Array.from(fileList)) {
        assertPageSize(file.size);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const id = await galleryRepo.savePhoto({
          bytes,
          ext: photoExtFromName(file.name),
        });
        await galleryRepo.addRef(id, "note", noteId);
      }
      await load();
    } catch (cause) {
      setError(errText(cause));
      await load();
    } finally {
      setAdding(false);
    }
  };

  const readPages = async () => {
    if (reading) return;
    setReading(true);
    setError(null);
    try {
      const inputs: OcrPageInput[] = [];
      for (const photoId of pages) {
        const page = await documentsRepo.readPage(photoId);
        if (page !== undefined) inputs.push(page);
      }
      const read = await readDocumentText(engine, inputs);
      await documentTextRepo.write(noteId, read.text);
      setText(read.text);
      setBlankPages(read.blankPages);
      setOpen(read.text.length > 0);
    } catch (cause) {
      setError(t("doc.readFailed", { detail: errText(cause) }));
    } finally {
      setReading(false);
    }
  };

  return (
    <section
      className="settings-section document-card"
      aria-label={t("doc.pages")}
    >
      <div className="document-card-head">
        <h2 className="settings-heading">{t("doc.pages")}</h2>
        <HelpTip text={t("doc.pagesHint")} />
      </div>
      {error === null ? null : (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}
      <p className="document-card-status">
        {pages.length === 0
          ? t("doc.noPages")
          : t("doc.pageCount", { count: pages.length })}
      </p>
      <div className="document-card-actions">
        <label className="btn">
          <IconPlus className="icon" />
          {adding ? t("doc.addingPages") : t("doc.addPages")}
          <input
            className="visually-hidden"
            type="file"
            accept={PAGE_ACCEPT}
            multiple
            disabled={adding}
            onChange={(e) => {
              // The camera on a phone, a file dialog on a desk — the same
              // input, because that is what the platform gives us.
              void addPages(e.target.files);
              e.target.value = "";
            }}
          />
        </label>
        {readerAvailable && pages.length > 0 && (
          <button
            type="button"
            className="btn"
            disabled={reading}
            onClick={() => void readPages()}
          >
            {reading ? t("doc.reading") : t("doc.readPages")}
          </button>
        )}
        {text.length > 0 && (
          <button
            type="button"
            className="btn"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? t("doc.hideText") : t("doc.showText")}
          </button>
        )}
        {pages.length > 0 && (
          <>
            <select
              className="input"
              aria-label={t("doc.pages")}
              value={chosenPage ?? pages[0] ?? ""}
              onChange={(event) => setChosenPage(Number(event.target.value))}
            >
              {pages.map((id, index) => (
                <option key={id} value={id}>
                  {t("doc.pageN", { page: index + 1 })}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn"
              onClick={() => setRedactPage(chosenPage ?? pages[0] ?? null)}
            >
              {t("doc.redact")}
            </button>
          </>
        )}
      </div>
      {budget !== null && (
        <p className="document-card-status">
          {budget.exhausted
            ? t("doc.budgetFull", { limit: mib(budget.limitBytes) })
            : t("doc.budget", {
                used: mib(budget.usedBytes),
                limit: mib(budget.limitBytes),
              })}
        </p>
      )}
      {text.length > 0 ? (
        <p className="document-card-status">
          {t("doc.pagesRead", { pages: pages.length })}
        </p>
      ) : (
        <p className="document-card-status">
          {readerAvailable ? t("doc.noTextYet") : t("doc.noReader")}
        </p>
      )}
      {blankPages > 0 && (
        <p className="document-card-status">
          {t("doc.blankPages", { count: blankPages })}
        </p>
      )}
      {open && text.length > 0 && (
        <pre className="document-card-text">{text}</pre>
      )}
      {redactPage === null ? null : (
        <RedactPageDialog
          noteId={noteId}
          photoId={redactPage}
          onClose={() => setRedactPage(null)}
          onSaved={() => void load()}
        />
      )}
    </section>
  );
}
