// Blacking out part of a page before it is shared.
//
// The boxes are dragged over the image in normalised coordinates (0..1), so
// what the user sees on screen is what gets burned into the file at whatever
// resolution the page actually is — a phone's 4000 px photo and a 700 px
// preview map to the same region.
//
// Two things this screen does deliberately, and the hint says both:
//
// * The saved page is a NEW image with the covered pixels replaced, not the
//   old one with a rectangle drawn over it (`lib/redact.ts` does the work and
//   says why that matters). It replaces the page in this note, and the original
//   photo is removed from the library — a redaction that kept the original
//   beside it would only be a promise about which one gets shared.
// * PNG only, because a JPEG cannot be rewritten without a codec this build
//   does not have. A JPEG page is named as a JPEG and the action is refused,
//   never performed halfway.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { documentsRepo, galleryRepo } from "../data/app.ts";
import { errText } from "../lib/errors.ts";
import {
  burnRedactions,
  isPng,
  pngSize,
  type RedactionBox,
} from "../lib/redact.ts";
import { Dialog } from "./Dialog.tsx";
import { HelpTip } from "./HelpTip.tsx";
import { useT } from "./useTranslation.ts";

/** A box as dragged, in fractions of the image. */
interface UnitBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The page's bytes, or the format that stops us rewriting it. */
type RedactSource =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; ext: string };

/** Ignore a stray click: nothing under four percent of the page is a box. */
const MIN_BOX = 0.04;

export function RedactPageDialog({
  noteId,
  photoId,
  onClose,
  onSaved,
}: {
  noteId: number;
  photoId: number;
  onClose: () => void;
  /** The card reloads its pages after the redacted copy replaces one. */
  onSaved: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const surface = useRef<HTMLDivElement | null>(null);
  const [source, setSource] = useState<RedactSource | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [boxes, setBoxes] = useState<UnitBox[]>([]);
  const [draft, setDraft] = useState<UnitBox | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let revoked: string | null = null;
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await documentsRepo.readPage(photoId);
        if (cancelled || loaded === undefined) return;
        if (!isPng(loaded.bytes)) {
          setSource({ ok: false, ext: loaded.ext });
          return;
        }
        const objectUrl = URL.createObjectURL(
          new Blob([new Uint8Array(loaded.bytes)], { type: "image/png" }),
        );
        revoked = objectUrl;
        setSource({ ok: true, bytes: loaded.bytes });
        setUrl(objectUrl);
      } catch (cause) {
        if (!cancelled) setError(errText(cause));
      }
    })();
    return () => {
      cancelled = true;
      if (revoked !== null) URL.revokeObjectURL(revoked);
    };
  }, [photoId]);

  const unitFromPointer = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, start: UnitBox) => {
      const rect = surface.current?.getBoundingClientRect();
      if (rect === undefined || rect.width === 0 || rect.height === 0) {
        return start;
      }
      const x = clamp01((event.clientX - rect.left) / rect.width);
      const y = clamp01((event.clientY - rect.top) / rect.height);
      return {
        x: Math.min(start.x, x),
        y: Math.min(start.y, y),
        w: Math.abs(x - start.x),
        h: Math.abs(y - start.y),
      };
    },
    [],
  );

  const pointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (saving) return;
    const rect = surface.current?.getBoundingClientRect();
    if (rect === undefined || rect.width === 0) return;
    const x = clamp01((event.clientX - rect.left) / rect.width);
    const y = clamp01((event.clientY - rect.top) / rect.height);
    event.currentTarget.setPointerCapture(event.pointerId);
    setDraft({ x, y, w: 0, h: 0 });
  };

  const pointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (draft === null) return;
    setDraft(unitFromPointer(event, draft));
  };

  const pointerUp = () => {
    if (draft === null) return;
    const finished = draft;
    setDraft(null);
    if (finished.w < MIN_BOX || finished.h < MIN_BOX) return;
    setBoxes((current) => [...current, finished]);
  };

  const save = async () => {
    if (source === null || !source.ok || boxes.length === 0 || saving) return;
    setSaving(true);
    setError(null);
    try {
      const size = pngSize(source.bytes);
      const pixelBoxes: RedactionBox[] = boxes.map((box) => ({
        x: box.x * size.width,
        y: box.y * size.height,
        width: box.w * size.width,
        height: box.h * size.height,
      }));
      const burned = burnRedactions(source.bytes, pixelBoxes);
      const newPhoto = await galleryRepo.savePhoto({
        bytes: burned,
        ext: "png",
      });
      await galleryRepo.addRef(newPhoto, "note", noteId);
      // The page this replaced leaves the note; a photo nothing else points at
      // leaves the library too, so the readable version is not still sitting
      // in the gallery under a name the user has stopped looking at.
      const refs = await galleryRepo.listRefs("note", noteId);
      const replaced = refs.find((ref) => ref.photo_id === photoId);
      if (replaced !== undefined) await galleryRepo.removeRef(replaced.id);
      const stillUsed = await galleryRepo.listRefsForPhoto(photoId);
      if (stillUsed.length === 0) await galleryRepo.deletePhoto(photoId);
      onSaved();
      onClose();
    } catch (cause) {
      setError(t("doc.redactFailed", { detail: errText(cause) }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog labelledBy={titleId} onClose={onClose} className="redact-dialog">
      <div className="dash-card-head">
        <h3 className="settings-heading" id={titleId}>
          {t("doc.redactTitle")}
        </h3>
        <HelpTip text={t("doc.redactHint")} />
      </div>
      {error === null ? null : (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}
      {source === null ? null : source.ok ? (
        <>
          <div
            ref={surface}
            className="redact-surface"
            role="presentation"
            onPointerDown={pointerDown}
            onPointerMove={pointerMove}
            onPointerUp={pointerUp}
            onPointerCancel={() => setDraft(null)}
          >
            {url === null ? null : (
              <img
                className="redact-image"
                src={url}
                alt={t("doc.redactPage")}
              />
            )}
            {[...boxes, ...(draft === null ? [] : [draft])].map(
              (box, index) => (
                <span
                  // A box has no identity of its own; the position in the list is
                  // what the user adds to and clears as one group.
                  // biome-ignore lint/suspicious/noArrayIndexKey: boxes are a list of regions, not rows
                  key={`${index}-${box.x}-${box.y}`}
                  className="redact-box"
                  style={{
                    left: `${box.x * 100}%`,
                    top: `${box.y * 100}%`,
                    width: `${box.w * 100}%`,
                    height: `${box.h * 100}%`,
                  }}
                />
              ),
            )}
          </div>
          <div className="redact-toolbar">
            <button
              type="button"
              className="btn"
              disabled={boxes.length === 0 || saving}
              onClick={() => setBoxes([])}
            >
              {t("doc.redactClear")}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={boxes.length === 0 || saving}
              onClick={() => void save()}
            >
              {saving ? t("doc.redactSaving") : t("doc.redactSave")}
            </button>
          </div>
        </>
      ) : (
        <p className="document-card-status">
          {t("doc.redactPngOnly", { ext: source.ext.toUpperCase() })}
        </p>
      )}
    </Dialog>
  );
}

function clamp01(value: number): number {
  if (value < 0) return 0;
  return value > 1 ? 1 : value;
}
