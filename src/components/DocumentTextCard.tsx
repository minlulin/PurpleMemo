// The page text a note's photos carry, beside the note itself.
//
// This is the surface for the batch's document work: it appears on a note that
// has page photos, says how much text has been read from them, and lets the
// text be read and inspected. Two rules from `lib/ocr.ts` are visible here
// rather than argued again:
//
// * **No engine, no button.** `isOcrAvailable` decides; when it is false the
//   card says what is missing in one plain sentence instead of offering an
//   action that cannot work. Nothing in this build ships an engine, so a fresh
//   note with photos shows exactly that sentence.
// * **The text stays here.** The hint behind "?" says so once, where the user
//   asks, and the card never implies the text travels with a backup or to a
//   phone.
//
// The card renders nothing at all for a note with no page photos: page text on
// a note that has no pages is not a state worth a heading.

import { useCallback, useEffect, useState } from "react";
import { documentTextRepo, galleryRepo } from "../data/app.ts";
import { errText } from "../lib/errors.ts";
import {
  activeOcrEngine,
  isOcrAvailable,
  type OcrPageInput,
  readDocumentText,
} from "../lib/ocr.ts";
import { HelpTip } from "./HelpTip.tsx";
import { useT } from "./useTranslation.ts";

export function DocumentTextCard({ noteId }: { noteId: number }) {
  const t = useT();
  const [pageCount, setPageCount] = useState(0);
  const [text, setText] = useState("");
  const [blankPages, setBlankPages] = useState(0);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [pages, stored] = await Promise.all([
        galleryRepo.listPhotosFor("note", noteId),
        documentTextRepo.read(noteId),
      ]);
      setPageCount(pages.length);
      setText(stored ?? "");
      setError(null);
    } catch (cause) {
      setError(errText(cause));
    }
  }, [noteId]);

  useEffect(() => {
    void load();
  }, [load]);

  const engine = activeOcrEngine();
  const readerAvailable = isOcrAvailable(engine);

  const readPages = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const pages = await galleryRepo.listPhotosFor("note", noteId);
      const inputs: OcrPageInput[] = [];
      for (const page of pages) {
        const bytes = await galleryRepo.readPhotoBytes(page.id);
        if (bytes !== undefined) inputs.push({ bytes, ext: page.ext });
      }
      const read = await readDocumentText(engine, inputs);
      await documentTextRepo.write(noteId, read.text);
      setText(read.text);
      setBlankPages(read.blankPages);
      setOpen(read.text.length > 0);
    } catch (cause) {
      setError(t("doc.readFailed", { detail: errText(cause) }));
    } finally {
      setBusy(false);
    }
  };

  if (pageCount === 0) return null;

  return (
    <section
      className="settings-section document-card"
      aria-label={t("doc.pageText")}
    >
      <div className="document-card-head">
        <h2 className="settings-heading">{t("doc.pageText")}</h2>
        <HelpTip text={t("doc.pageTextHint")} />
      </div>
      {error === null ? null : (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}
      <p className="document-card-status">
        {text.length > 0
          ? t("doc.pagesRead", { pages: pageCount })
          : readerAvailable
            ? t("doc.noTextYet")
            : t("doc.noReader")}
      </p>
      {blankPages > 0 && (
        <p className="document-card-status">
          {t("doc.blankPages", { count: blankPages })}
        </p>
      )}
      <div className="document-card-actions">
        {readerAvailable && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void readPages()}
          >
            {busy ? t("doc.reading") : t("doc.readPages")}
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
      </div>
      {open && text.length > 0 && (
        <pre className="document-card-text">{text}</pre>
      )}
    </section>
  );
}
