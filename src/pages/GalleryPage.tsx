// P3e Gallery page: photo storage via the driver's content-addressed
// photo commands; the page adds pick-to-save, thumbnails, per-photo
// note/taken-date, links to notes/memories/jobs (photo_refs) and delete.
// Talks only to the gallery + picker repos.
//
// Memory discipline: the grid holds one ~30 kB thumbnail per
// photo, and the full-resolution bytes of exactly ONE photo — the open
// inspector — are decoded at a time and their object URL released the moment
// the selection changes, closes, or the photo is deleted. Thumbnails are
// generated here (canvas) once per photo and stored beside it, so a grid visit
// only ever reads thumbs.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import {
  IconCalendar,
  IconClose,
  IconGallery,
  IconPlus,
  IconTrash,
} from "../components/icons.tsx";
import { LoadErrorBanner } from "../components/LoadErrorBanner.tsx";
import { Skeleton } from "../components/Skeleton.tsx";
import { useToast } from "../components/Toast.tsx";
import { useT } from "../components/useTranslation.ts";
import {
  businessRepo,
  galleryRepo,
  memoriesRepo,
  notesRepo,
} from "../data/app.ts";
import { errText } from "../lib/errors.ts";
import {
  assertPickablePhotoSize,
  createThumbUrlBook,
  photoExtFromName,
} from "../lib/gallery.ts";
import type { MessageKey } from "../lib/i18n.ts";
import { createLoadGuard } from "../lib/loads.ts";
import { makeThumbnail } from "../lib/thumbs.ts";
import type {
  JobRow,
  MemoryRow,
  NoteTitleRow,
  PhotoRefEntity,
  PhotoRefRow,
  PhotoRow,
} from "../lib/types.ts";

/**
 * How many thumbnails ride in one IPC read (audit M8). The grid used to make
 * one round trip per tile; a group of eight is about 240 kB of base64, small
 * enough to keep the reply bounded and large enough to cut the calls eightfold.
 */
const THUMB_BATCH_SIZE = 8;

const ENTITY_LABELS: Record<PhotoRefEntity, MessageKey> = {
  note: "gallery.entity.note",
  memory: "gallery.entity.memory",
  job: "gallery.entity.job",
};
const ENTITY_KEYS = Object.keys(ENTITY_LABELS) as PhotoRefEntity[];

function bytesUrl(bytes: Uint8Array): string {
  return URL.createObjectURL(new Blob([bytes as BlobPart]));
}

export default function GalleryPage() {
  const t = useT();
  const toast = useToast();
  const [photos, setPhotos] = useState<PhotoRow[]>([]);
  /** Grid object URLs — one small thumbnail per photo. */
  const [thumbs, setThumbs] = useState<Map<number, string>>(new Map());
  /**
   * Owns every grid object URL (review P2-4). The page used to keep a bare
   * `thumbsRef` and revoke inline, which leaked one URL per still-visible
   * photo on every reload — see `createThumbUrlBook`.
   */
  const thumbUrls = useMemo(
    () =>
      createThumbUrlBook({
        create: bytesUrl,
        revoke: (url) => URL.revokeObjectURL(url),
      }),
    [],
  );
  /** The ONE full-resolution image that is currently open, if any. */
  const [full, setFull] = useState<{ id: number; url: string } | null>(null);
  const fullRef = useRef<{ id: number; url: string } | null>(null);
  const fullReqRef = useRef(0);
  const [selected, setSelected] = useState<PhotoRow | null>(null);
  const [selectedRefs, setSelectedRefs] = useState<PhotoRefRow[]>([]);
  const [notes, setNotes] = useState<NoteTitleRow[]>([]);
  const [memories, setMemories] = useState<MemoryRow[]>([]);
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [linkDraft, setLinkDraft] = useState<{
    type: PhotoRefEntity;
    id: number | "";
  }>({ type: "note", id: "" });
  const [edit, setEdit] = useState({ note: "", takenDate: "" });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [retryingId, setRetryingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const thumbWriteNoticeRef = useRef(false);

  const saveThumb = useCallback(
    async (photoId: number, thumb: Uint8Array): Promise<void> => {
      try {
        await galleryRepo.saveThumb(photoId, thumb);
      } catch {
        // A thumbnail is derived cache data, so the photo remains saved and
        // usable. The failed cache write is still user-believed state and must
        // not disappear without a notice.
        if (!thumbWriteNoticeRef.current) {
          thumbWriteNoticeRef.current = true;
          toast.error(t("common.somethingWentWrong"));
        }
      }
    },
    [t, toast],
  );

  const reload = useCallback(async () => {
    setLoadFailed(false);
    try {
      const list = await galleryRepo.listPhotos();
      setPhotos(list);
      setError(null);
      setLoadFailed(false);
      return list;
    } catch {
      setLoadFailed(true);
      return [];
    }
  }, []);

  /**
   * The link-picker's three lists (C6). They used to load once at mount and
   * never again, so a job renamed in BusinessPage — or a note or memory edited
   * anywhere else — kept its old title in "Linked to" and the picker for the
   * rest of the session. Reloaded on mount and every time the inspector opens,
   * which is the only place these lists render.
   */
  const loadPickerLists = useCallback(async (isCancelled?: () => boolean) => {
    try {
      const [ns, ms, js] = await Promise.all([
        // id + title only — `listNoteTitles` answers `NoteTitleRow[]`, so the
        // dropdown can never read a column this projection omits (J1).
        notesRepo.listNoteTitles(),
        memoriesRepo.listMemories(),
        businessRepo.listJobs(),
      ]);
      if (isCancelled?.()) return;
      setNotes(ns);
      setMemories(ms);
      setJobs(js);
    } catch (e) {
      if (!isCancelled?.()) setError(errText(e));
    }
  }, []);

  /**
   * Small bytes for a grid tile: the stored thumbnail, or one generated from
   * the full-res bytes and stored for next time. Photos saved before this
   * phase — and photos restored from a backup, which deliberately carry no
   * thumbnails — pay that cost once.
   */
  const thumbBytesFor = useCallback(
    async (photo: PhotoRow) => {
      const stored = await galleryRepo
        .readThumbBytes(photo.id)
        .catch(() => null);
      if (stored && stored.length > 0) return stored;
      const bytes = await galleryRepo.readPhotoBytes(photo.id);
      if (!bytes) throw new Error(`Photo ${photo.id} could not be read.`);
      const thumb = await makeThumbnail(bytes);
      // Best effort: a failed write costs a regeneration later, never a tile.
      await saveThumb(photo.id, thumb);
      return thumb;
    },
    [saveThumb],
  );

  const loadThumbs = useCallback(
    async (list: PhotoRow[], isCancelled?: () => boolean) => {
      const next = new Map<number, string>();
      // One read per group, not per tile (audit M8). A tile whose thumbnail is
      // not stored yet pays its own generation — that is the rare path, and it
      // stores the result so the next visit is a batched read again.
      for (let start = 0; start < list.length; start += THUMB_BATCH_SIZE) {
        const group = list.slice(start, start + THUMB_BATCH_SIZE);
        if (isCancelled?.()) return;
        const stored = await galleryRepo
          .readThumbBatch(group.map((photo) => photo.id))
          .catch(() => new Map<number, Uint8Array>());
        for (const photo of group) {
          if (isCancelled?.()) {
            thumbUrls.revokeAll(next.values());
            return;
          }
          try {
            const bytes = stored.get(photo.id) ?? (await thumbBytesFor(photo));
            next.set(photo.id, thumbUrls.create(bytes));
          } catch {
            // Missing or undecodable: a placeholder tile — never break the grid.
          }
        }
      }
      if (isCancelled?.()) {
        // These URLs were never tracked, so the book cannot know about them.
        thumbUrls.revokeAll(next.values());
        return;
      }
      setThumbs(thumbUrls.swap(next));
    },
    [thumbBytesFor, thumbUrls],
  );

  /** Release the open full-resolution image (replacing one drops the old). */
  const dropFull = useCallback(() => {
    if (fullRef.current) URL.revokeObjectURL(fullRef.current.url);
    fullRef.current = null;
    fullReqRef.current += 1;
    setFull(null);
  }, []);

  /** Guards the link list against an out-of-order select. */
  const refsGuard = useMemo(() => createLoadGuard(), []);

  const loadFull = async (photo: PhotoRow) => {
    const req = ++fullReqRef.current;
    try {
      const bytes = await galleryRepo.readPhotoBytes(photo.id);
      if (!bytes || req !== fullReqRef.current) return;
      const url = bytesUrl(bytes);
      if (fullRef.current) URL.revokeObjectURL(fullRef.current.url);
      fullRef.current = { id: photo.id, url };
      setFull(fullRef.current);
    } catch (e) {
      if (req === fullReqRef.current) setError(errText(e));
    }
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const list = await reload();
      if (cancelled) return;
      await loadThumbs(list, () => cancelled);
      if (cancelled) return;
      await loadPickerLists(() => cancelled);
      if (!cancelled) setLoading(false);
    })();
    return () => {
      cancelled = true;
      thumbUrls.clear();
      if (fullRef.current) URL.revokeObjectURL(fullRef.current.url);
      fullRef.current = null;
    };
  }, [reload, loadThumbs, loadPickerLists, thumbUrls]);

  const pickFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setSaving(true);
    try {
      for (const file of Array.from(fileList)) {
        // I2: the size is known before anything reads the file, so the
        // 25 MiB ceiling is applied here — not after `arrayBuffer()` has
        // copied the whole thing into the renderer and IPC has copied it
        // again. `photo_save` still refuses the bytes it receives; this
        // preflight only means an oversized pick is never read at all.
        assertPickablePhotoSize(file.size);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const id = await galleryRepo.savePhoto({
          bytes,
          ext: photoExtFromName(file.name),
        });
        // Thumbnail right away: the grid then never reads these bytes again.
        // Undecodable in this webview means no tile image (the inspector could
        // not have shown it either) — the photo itself is saved either way.
        const thumb = await makeThumbnail(bytes).catch(() => null);
        if (thumb) {
          await saveThumb(id, thumb);
        }
      }
      // One reload path for both the list and the thumbnails: a just-saved
      // photo has a stored thumbnail, so this only reads small bytes.
      await loadThumbs(await reload());
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const retryThumb = async (photo: PhotoRow) => {
    if (retryingId !== null) return;
    setRetryingId(photo.id);
    try {
      await loadThumbs(await reload());
    } catch (e) {
      setError(errText(e));
    } finally {
      setRetryingId(null);
    }
  };

  const select = async (photo: PhotoRow) => {
    // Refresh the picker's labels each time the inspector opens (C6): titles
    // are the one part of these three lists that other pages can change.
    void loadPickerLists();
    setSelected(photo);
    setEdit({ note: photo.note, takenDate: photo.taken_date ?? "" });
    setLinkDraft({ type: "note", id: "" });
    // Full resolution only for the photo that is actually open.
    void loadFull(photo);
    // Clicking photo A then photo B can resolve in the other order, which left
    // A's link list rendered under B.
    const token = refsGuard.begin();
    try {
      const refs = await galleryRepo.listRefsForPhoto(photo.id);
      if (refsGuard.isCurrent(token)) setSelectedRefs(refs);
    } catch (e) {
      if (refsGuard.isCurrent(token)) setError(errText(e));
    }
  };

  const closeInspector = useCallback(() => {
    dropFull();
    refsGuard.cancel();
    setSelected(null);
  }, [dropFull, refsGuard]);

  const saveMeta = async () => {
    if (!selected) return;
    try {
      await galleryRepo.updatePhoto(selected.id, {
        note: edit.note,
        takenDate: edit.takenDate.length > 0 ? edit.takenDate : null,
      });
      const updated = await galleryRepo.getPhoto(selected.id);
      if (updated) setSelected(updated);
      await reload();
    } catch (e) {
      setError(errText(e));
    }
  };

  const removePhoto = async (photo: PhotoRow) => {
    try {
      await galleryRepo.deletePhoto(photo.id);
      setThumbs(thumbUrls.drop(photo.id));
      if (selected?.id === photo.id) {
        if (fullRef.current?.id === photo.id) dropFull();
        setSelected(null);
        setSelectedRefs([]);
      }
      await reload();
    } catch (e) {
      setError(errText(e));
    }
  };

  const titleOf = (type: PhotoRefEntity, id: number): string => {
    if (type === "note")
      return (
        notes.find((n) => n.id === id)?.title ?? t("gallery.noteNumber", { id })
      );
    if (type === "memory")
      return (
        memories.find((m) => m.id === id)?.title ??
        t("gallery.memoryNumber", { id })
      );
    return (
      jobs.find((j) => j.id === id)?.title ?? t("gallery.jobNumber", { id })
    );
  };

  const addingLinkRef = useRef(false);
  const [addingLink, setAddingLink] = useState(false);
  const addLink = async () => {
    if (addingLinkRef.current) return;
    if (!selected || linkDraft.id === "") return;
    const id = linkDraft.id;
    if (
      selectedRefs.some(
        (r) => r.entity_type === linkDraft.type && r.entity_id === id,
      )
    )
      return;
    addingLinkRef.current = true;
    setAddingLink(true);
    try {
      await galleryRepo.addRef(selected.id, linkDraft.type, id);
      setSelectedRefs(await galleryRepo.listRefsForPhoto(selected.id));
      setLinkDraft({ type: linkDraft.type, id: "" });
    } catch (e) {
      setError(errText(e));
    } finally {
      addingLinkRef.current = false;
      setAddingLink(false);
    }
  };

  const removeLink = async (ref: PhotoRefRow) => {
    try {
      await galleryRepo.removeRef(ref.id);
      if (selected)
        setSelectedRefs(await galleryRepo.listRefsForPhoto(selected.id));
    } catch (e) {
      setError(errText(e));
    }
  };

  const pickerRows = (): Record<
    PhotoRefEntity,
    { id: number; title: string }[]
  > => ({
    note: notes.map((n) => ({ id: n.id, title: n.title })),
    memory: memories.map((m) => ({ id: m.id, title: m.title })),
    job: jobs.map((j) => ({ id: j.id, title: j.title })),
  });

  return (
    <div className="budget-page">
      <header className="page-header">
        <div className="page-header-main">
          <div className="page-title-row">
            <span className="page-icon-badge">
              <IconGallery className="icon" />
            </span>
            <div>
              <h2 className="editor-title">{t("gallery.title")}</h2>
            </div>
          </div>
        </div>
        <div className="page-actions">
          <label className="btn btn-primary">
            <IconPlus className="icon" />
            {saving ? t("gallery.saving") : t("gallery.add")}
            <input
              className="visually-hidden"
              type="file"
              accept="image/*"
              multiple
              disabled={saving}
              onChange={(e) => {
                void pickFiles(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
        </div>
      </header>

      <LoadErrorBanner failed={loadFailed} onRetry={() => void reload()} />
      {error !== null ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="settings-section">
        <div className="dash-card-head">
          <h3 className="side-heading">{t("gallery.stored")}</h3>
          {loadFailed ? null : <span className="badge">{photos.length}</span>}
        </div>
        {loading ? (
          <div className="skeleton-grid">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Skeleton
                key={`thumb-${i}`}
                variant="card"
                className="is-thumb"
              />
            ))}
          </div>
        ) : loadFailed ? null : photos.length === 0 ? (
          <EmptyState>{t("gallery.empty")}</EmptyState>
        ) : (
          <div className="photo-grid">
            {photos.map((photo) => {
              const url = thumbs.get(photo.id);
              if (!url) {
                return (
                  <div key={photo.id} className="photo-thumb is-failed">
                    <span className="muted">{t("gallery.thumbMissing")}</span>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={retryingId !== null}
                      aria-label={t("gallery.thumbRetry")}
                      onClick={() => void retryThumb(photo)}
                    >
                      {retryingId === photo.id
                        ? t("common.wait")
                        : t("gallery.thumbRetry")}
                    </button>
                  </div>
                );
              }
              return (
                <button
                  key={photo.id}
                  type="button"
                  className={
                    selected?.id === photo.id
                      ? "photo-thumb is-active"
                      : "photo-thumb"
                  }
                  onClick={() => void select(photo)}
                >
                  <img
                    src={url}
                    alt={
                      photo.note || t("gallery.photoNumber", { id: photo.id })
                    }
                  />
                  {photo.note ? (
                    <span className="photo-thumb-overlay">{photo.note}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </section>

      {selected ? (
        <Dialog labelledBy="photo-inspector-title" onClose={closeInspector}>
          <div className="modal-head">
            <h3 className="side-heading" id="photo-inspector-title">
              {t("gallery.inspector")}
            </h3>
            <div className="editor-row">
              <ConfirmButton
                className="btn btn-danger"
                what={t("gallery.deleteWhat")}
                onConfirm={() => removePhoto(selected)}
              >
                <IconTrash className="icon" /> {t("gallery.delete")}
              </ConfirmButton>
              <button
                type="button"
                className="btn btn-icon"
                aria-label={t("gallery.closeInspector")}
                title={t("common.close")}
                // biome-ignore lint/a11y/noAutofocus: the dialog's first stop
                autoFocus
                onClick={closeInspector}
              >
                <IconClose className="icon" />
              </button>
            </div>
          </div>
          {/* Full resolution once it arrives; the thumbnail — already in
           *  memory — stands in while the bytes are read. */}
          {full?.id === selected.id ? (
            <img
              className="photo-full"
              src={full.url}
              alt={
                selected.note || t("gallery.photoNumber", { id: selected.id })
              }
            />
          ) : thumbs.get(selected.id) ? (
            <img
              className="photo-full"
              src={thumbs.get(selected.id)}
              alt={
                selected.note || t("gallery.photoNumber", { id: selected.id })
              }
            />
          ) : null}
          <div className="inline-form">
            <input
              className="input"
              placeholder={t("gallery.notePlaceholder")}
              aria-label={t("gallery.noteAria")}
              value={edit.note}
              onChange={(e) => setEdit({ ...edit, note: e.target.value })}
            />
            <span className="input-icon-wrap">
              <input
                className="input"
                type="date"
                aria-label={t("gallery.takenAria")}
                value={edit.takenDate}
                onChange={(e) =>
                  setEdit({ ...edit, takenDate: e.target.value })
                }
              />
              <IconCalendar className="icon input-icon is-end" />
            </span>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void saveMeta()}
            >
              {t("common.save")}
            </button>
          </div>

          <div className="contact-section">
            <h3 className="side-heading">{t("gallery.linkedTo")}</h3>
            {selectedRefs.length === 0 ? (
              <p className="muted">{t("gallery.notLinked")}</p>
            ) : (
              <ul className="budget-list">
                {selectedRefs.map((ref) => (
                  <li key={ref.id} className="budget-row">
                    <span>
                      <span className="chip">
                        {t(ENTITY_LABELS[ref.entity_type])}
                      </span>{" "}
                      <b>{titleOf(ref.entity_type, ref.entity_id)}</b>
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => void removeLink(ref)}
                    >
                      {t("gallery.unlink")}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void addLink();
              }}
            >
              <select
                className="select"
                aria-label={t("gallery.linkType")}
                value={linkDraft.type}
                onChange={(e) =>
                  setLinkDraft({
                    type: e.target.value as PhotoRefEntity,
                    id: "",
                  })
                }
              >
                {ENTITY_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {t(ENTITY_LABELS[key])}
                  </option>
                ))}
              </select>
              <select
                className="select"
                aria-label={t("gallery.linkTarget")}
                value={linkDraft.id === "" ? "" : String(linkDraft.id)}
                onChange={(e) =>
                  setLinkDraft({
                    ...linkDraft,
                    id: e.target.value === "" ? "" : Number(e.target.value),
                  })
                }
              >
                <option value="">{t("gallery.choose")}</option>
                {pickerRows()[linkDraft.type].map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.title || t("gallery.photoNumber", { id: r.id })}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                className="btn"
                disabled={linkDraft.id === "" || addingLink}
              >
                {t("gallery.link")}
              </button>
            </form>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
