// The phone's Memories screen: dated memories with Upcoming, On this day,
// Month and All views, add/edit and delete with confirm. Memories stay on this
// phone (C2) and backup covers them. Contact dates stay on the desktop.

import { useCallback, useState } from "react";
import { memoriesRepo } from "../../data/app.ts";
import {
  addDays,
  shiftYearMonth,
  todayLocal,
  yearMonthOf,
} from "../../lib/dates.ts";
import { errText } from "../../lib/errors.ts";
import { formatDate } from "../../lib/format.ts";
import type { MessageKey } from "../../lib/i18n.ts";
import { monthLabel } from "../../lib/journal.ts";
import type { MemoryRow } from "../../lib/types.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { Dialog } from "../Dialog.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { LoadingMessage, LoadMessage, useLoad } from "./common.tsx";

type MemoryView = "upcoming" | "onthisday" | "month" | "all";

const VIEWS: { key: MemoryView; labelKey: MessageKey }[] = [
  { key: "upcoming", labelKey: "memories.view.upcoming" },
  { key: "onthisday", labelKey: "memories.view.onthisday" },
  { key: "month", labelKey: "memories.view.month" },
  { key: "all", labelKey: "memories.view.all" },
];

export function MemoriesScreen() {
  const t = useT();
  const locale = useLocale();
  const today = todayLocal();
  const [view, setView] = useState<MemoryView>("upcoming");
  const [month, setMonth] = useState(() => yearMonthOf(today));
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<MemoryRow | null>(null);
  const load = useCallback(async () => {
    if (view === "upcoming")
      return memoriesRepo.upcoming(addDays(today, -1), 15);
    if (view === "onthisday") return memoriesRepo.onThisDay(today);
    if (view === "month") return memoriesRepo.monthFeed(month);
    return memoriesRepo.listMemories();
  }, [view, month, today]);
  const { data, failed, loading, reload } = useLoad(load);
  const rows = data ?? [];

  const remove = async (id: number) => {
    setError(null);
    try {
      await memoriesRepo.deleteMemory(id);
      if (editing?.id === id) setEditing(null);
      reload();
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <section className="mobile-page">
      <div className="mobile-section-head">
        <p className="mobile-section-kicker">{t("nav.memories")}</p>
        <HelpTip text={t("mobile.memories.localHint")} />
      </div>
      <div className="mobile-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => setCreating(true)}
        >
          {t("memories.newTitle")}
        </button>
      </div>
      <section className="mobile-actions" aria-label={t("memories.viewsAria")}>
        {VIEWS.map((item) => (
          <button
            key={item.key}
            type="button"
            className={view === item.key ? "btn is-on" : "btn btn-ghost"}
            aria-pressed={view === item.key}
            onClick={() => setView(item.key)}
          >
            {t(item.labelKey)}
          </button>
        ))}
      </section>
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      {error !== null ? (
        <p className="mobile-error" role="alert">
          {error}
        </p>
      ) : null}
      {view === "month" ? (
        <div className="mobile-actions mobile-nav-row">
          <button
            type="button"
            className="btn btn-ghost"
            aria-label={t("month.previous")}
            onClick={() => setMonth((m) => shiftYearMonth(m, -1))}
          >
            {t("month.previous")}
          </button>
          <span className="mobile-card-title">{monthLabel(month, t)}</span>
          <button
            type="button"
            className="btn btn-ghost"
            aria-label={t("month.next")}
            onClick={() => setMonth((m) => shiftYearMonth(m, 1))}
          >
            {t("month.next")}
          </button>
        </div>
      ) : null}
      {data !== null && rows.length === 0 ? (
        <EmptyState>{t("memories.empty")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("memories.viewsAria")}>
        {rows.map((memory) => (
          <li key={memory.id} className="mobile-card">
            <span className="mobile-wallet-line">
              <span className="mobile-card-title">{memory.title}</span>
              <span className="mobile-card-meta">
                {formatDate(locale, memory.memory_date)}
              </span>
            </span>
            {memory.note.trim() !== "" ? (
              <span className="mobile-card-meta">{memory.note}</span>
            ) : null}
            <span className="row-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setEditing(memory)}
              >
                {t("common.edit")}
              </button>
              <ConfirmButton
                className="btn btn-ghost"
                what={t("memories.deleteWhat")}
                onConfirm={() => remove(memory.id)}
              >
                {t("common.moveToTrash")}
              </ConfirmButton>
            </span>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="mobile-link-btn"
        onClick={reload}
        hidden={!failed}
      >
        {t("common.tryAgain")}
      </button>
      {creating ? (
        <MemoryDialog
          memory={null}
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            reload();
          }}
        />
      ) : null}
      {editing !== null ? (
        <MemoryDialog
          memory={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      ) : null}
    </section>
  );
}

function MemoryDialog({
  memory,
  onClose,
  onSaved,
}: {
  memory: MemoryRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [title, setTitle] = useState(memory?.title ?? "");
  const [memoryDate, setMemoryDate] = useState(
    memory?.memory_date ?? todayLocal(),
  );
  const [note, setNote] = useState(memory?.note ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const ready = title.trim() !== "" && memoryDate !== "";

  const save = async () => {
    if (!ready || saving) return;
    setSaving(true);
    setError(null);
    try {
      if (memory === null) {
        await memoriesRepo.createMemory({
          title: title.trim(),
          memoryDate,
          note: note.trim(),
        });
      } else {
        await memoriesRepo.updateMemory(memory.id, {
          title: title.trim(),
          memoryDate,
          note: note.trim(),
        });
      }
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog labelledBy="mobile-memory-title" onClose={onClose} locked={saving}>
      <h2 className="editor-title" id="mobile-memory-title">
        {memory === null ? t("memories.newTitle") : t("memories.editTitle")}
      </h2>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mobile-field">
          <span>{t("memories.titleLabel")}</span>
          <input
            className="input"
            type="text"
            value={title}
            disabled={saving}
            placeholder={t("memories.titlePlaceholder")}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("memories.dateLabel")}</span>
          <input
            className="input"
            type="date"
            value={memoryDate}
            disabled={saving}
            onChange={(event) => setMemoryDate(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("memories.noteLabel")}</span>
          <textarea
            className="input"
            rows={3}
            value={note}
            disabled={saving}
            placeholder={t("memories.notePlaceholder")}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
        </label>
        {error !== null ? (
          <p className="mobile-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={saving}
            onClick={onClose}
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={saving || !ready}
          >
            {saving
              ? t("notes.saving")
              : memory === null
                ? t("memories.add")
                : t("common.saveChanges")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
