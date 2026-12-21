// The phone's Tasks screen and its create form.

import { useCallback, useEffect, useRef, useState } from "react";
import { tasksRepo } from "../../data/app.ts";
import { todayLocal } from "../../lib/dates.ts";
import { formatDate } from "../../lib/format.ts";
import type { MessageKey } from "../../lib/i18n.ts";
import { quickAddReminderAt } from "../../lib/quickAdd.ts";
import type { TaskRow } from "../../lib/types.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { Dialog } from "../Dialog.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { QuickAddChips, useQuickAdd } from "../QuickAddChips.tsx";
import { useToast } from "../Toast.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { LoadMessage, SaveMessage, useLoad } from "./common.tsx";
import { RemindersPanel } from "./reminders.tsx";
import { MobileScreen, MobileSection, MobileSkeletonList } from "./ui.tsx";

type Repeat = TaskRow["repeat"];

const REPEAT_LABEL_KEYS: Record<Repeat, MessageKey> = {
  none: "tasks.repeat.none",
  daily: "tasks.repeat.daily",
  weekly: "tasks.repeat.weekly",
  monthly: "tasks.repeat.monthly",
};

const REPEATS: readonly Repeat[] = ["none", "daily", "weekly", "monthly"];

export function TasksScreen({
  focusId = null,
}: {
  /** A task opened from search: open its edit surface once it has loaded. */
  focusId?: number | null;
}) {
  const t = useT();
  const locale = useLocale();
  const load = useCallback(() => tasksRepo.listTasks(true), []);
  const { data, failed, loading, reload } = useLoad(load);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [editing, setEditing] = useState<TaskRow | null>(null);
  const [actionError, setActionError] = useState<MessageKey | null>(null);

  // Completing goes through `completeTask`, the function the desktop Tasks
  // page and the Dashboard already share: a repeating task rolls its due date
  // forward and stays open, and a one-off is closed. Reopening keeps the
  // desktop's `toggleTask(id, false)`.
  const complete = async (task: TaskRow) => {
    if (busyId !== null) return;
    setBusyId(task.id);
    setActionError(null);
    try {
      await tasksRepo.completeTask(task.id, todayLocal());
      reload();
    } catch {
      setActionError("mobile.tasks.saveFailed");
    } finally {
      setBusyId(null);
    }
  };

  const reopen = async (task: TaskRow) => {
    if (busyId !== null) return;
    setBusyId(task.id);
    setActionError(null);
    try {
      await tasksRepo.toggleTask(task.id, false);
      reload();
    } catch {
      setActionError("mobile.tasks.saveFailed");
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: number): Promise<boolean> => {
    if (busyId !== null) return false;
    setBusyId(id);
    setActionError(null);
    try {
      await tasksRepo.deleteTask(id);
      reload();
      return true;
    } catch {
      setActionError("mobile.tasks.deleteFailed");
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const tasks = data ?? [];
  const open = tasks.filter((task) => task.done === 0);
  const done = tasks.filter((task) => task.done === 1);
  const focusedRef = useRef<number | null>(null);

  useEffect(() => {
    if (focusId === null || data === null || focusedRef.current === focusId) {
      return;
    }
    focusedRef.current = focusId;
    const task = data.find((row) => row.id === focusId);
    if (task !== undefined) setEditing(task);
  }, [focusId, data]);

  return (
    <MobileScreen>
      {loading && data === null ? <MobileSkeletonList rows={5} /> : null}
      <LoadMessage failed={failed} onRetry={reload} />
      {actionError !== null ? (
        <p className="mobile-error" role="alert">
          {t(actionError)}
        </p>
      ) : null}
      {data !== null && open.length === 0 ? (
        <EmptyState>{t("tasks.empty")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("tasks.openAria")}>
        {open.map((task) => (
          <li key={task.id}>
            <div className="mobile-row">
              <input
                type="checkbox"
                checked={false}
                disabled={busyId === task.id}
                aria-label={t("mobile.markDoneOf", { title: task.title })}
                onChange={() => void complete(task)}
              />
              <button
                type="button"
                className="mobile-row-main"
                onClick={() => setEditing(task)}
              >
                <span className="mobile-row-text">
                  {task.title}
                  {task.due_date !== null ? (
                    <span className="mobile-row-meta">
                      {task.due_date < todayLocal()
                        ? t("tasks.overdue")
                        : t("tasks.due", {
                            date: formatDate(locale, task.due_date),
                          })}
                    </span>
                  ) : null}
                  {task.repeat !== "none" ? (
                    <span className="mobile-row-meta">
                      {t(REPEAT_LABEL_KEYS[task.repeat])}
                    </span>
                  ) : null}
                  {task.note !== "" ? (
                    <span className="mobile-row-meta">{task.note}</span>
                  ) : null}
                </span>
              </button>
            </div>
          </li>
        ))}
      </ul>
      {done.length > 0 ? (
        <MobileSection title={t("tasks.completed")}>
          <ul className="mobile-list" aria-label={t("tasks.completed")}>
            {done.map((task) => (
              <li key={task.id}>
                <div className="mobile-row is-done">
                  <input
                    type="checkbox"
                    checked
                    disabled={busyId === task.id}
                    aria-label={t("mobile.markNotDoneOf", {
                      title: task.title,
                    })}
                    onChange={() => void reopen(task)}
                  />
                  <button
                    type="button"
                    className="mobile-row-main"
                    onClick={() => setEditing(task)}
                  >
                    <span className="mobile-row-text">{task.title}</span>
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </MobileSection>
      ) : null}
      {editing !== null ? (
        <TaskEditDialog
          task={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
          onDelete={async () => {
            if (await remove(editing.id)) setEditing(null);
          }}
        />
      ) : null}
      <RemindersPanel />
    </MobileScreen>
  );
}

/** Edit a task's title, due date, repeat and note through `updateTask`. */
function TaskEditDialog({
  task,
  onClose,
  onSaved,
  onDelete,
}: {
  task: TaskRow;
  onClose: () => void;
  onSaved: () => void;
  onDelete: () => Promise<void>;
}) {
  const t = useT();
  const [title, setTitle] = useState(task.title);
  const [dueDate, setDueDate] = useState(task.due_date ?? "");
  const [repeat, setRepeat] = useState<Repeat>(task.repeat);
  const [note, setNote] = useState(task.note);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const save = async () => {
    const trimmed = title.trim();
    if (trimmed === "" || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await tasksRepo.updateTask(task.id, {
        title: trimmed,
        dueDate: dueDate === "" ? null : dueDate,
        repeat,
        note,
      });
      onSaved();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      sheet
      labelledBy="mobile-task-edit-title"
      onClose={onClose}
      locked={busy}
    >
      <h2 className="editor-title" id="mobile-task-edit-title">
        {t("mobile.tasks.editTitle")}
      </h2>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mobile-field">
          <span>{t("tasks.titleLabel")}</span>
          <input
            className="input"
            type="text"
            value={title}
            placeholder={t("tasks.titlePlaceholder")}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("tasks.dueLabel")}</span>
          <input
            className="input"
            type="date"
            value={dueDate}
            aria-label={t("tasks.dueAria")}
            onChange={(event) => setDueDate(event.currentTarget.value)}
          />
        </label>
        <label className="mobile-field">
          <span>{t("tasks.repeatLabel")}</span>
          <select
            className="input"
            value={repeat}
            aria-label={t("tasks.repeatAria")}
            onChange={(event) => setRepeat(event.currentTarget.value as Repeat)}
          >
            {REPEATS.map((value) => (
              <option key={value} value={value}>
                {t(REPEAT_LABEL_KEYS[value])}
              </option>
            ))}
          </select>
        </label>
        <label className="mobile-field">
          <span>{t("tasks.noteLabel")}</span>
          <input
            className="input"
            type="text"
            value={note}
            placeholder={t("tasks.notePlaceholder")}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
        </label>
        {failed ? (
          <p className="mobile-error" role="alert">
            {t("mobile.tasks.saveFailed")}
          </p>
        ) : null}
        <div className="mobile-actions">
          <ConfirmButton
            className="btn btn-ghost"
            what={t("tasks.deleteWhat")}
            disabled={busy}
            onConfirm={onDelete}
          >
            {t("common.moveToTrash")}
          </ConfirmButton>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={onClose}
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || title.trim() === ""}
          >
            {busy ? t("notes.saving") : t("common.save")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function TaskCompose({ onDone }: { onDone: () => void }) {
  const t = useT();
  const toast = useToast();
  const [title, setTitle] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const quick = useQuickAdd(title, "task");

  const save = async () => {
    const finalTitle = quick.title.trim();
    if (finalTitle === "" || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const id = await tasksRepo.createTask({
        title: finalTitle,
        dueDate: quick.due ?? (dueDate === "" ? null : dueDate),
        repeat: quick.repeat ?? undefined,
      });
      let reminderFailed = false;
      if (quick.time !== null) {
        const remindAt = quickAddReminderAt(
          { due: quick.due, time: quick.time },
          todayLocal(),
        );
        if (remindAt !== null) {
          try {
            await tasksRepo.createReminder({ title: finalTitle, remindAt });
          } catch {
            // The task is saved; a reminder that could not be armed is not a
            // reason to claim the task failed, but the toast says so.
            reminderFailed = true;
          }
        }
      }
      if (reminderFailed) {
        toast.error(t("tasks.savedNoReminder"));
      } else {
        toast.success(t("tasks.added"), {
          label: t("common.undo"),
          run: () => {
            void tasksRepo
              .deleteTask(id)
              .catch(() => toast.error(t("common.somethingWentWrong")));
          },
        });
      }
      quick.reset();
      onDone();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <MobileScreen>
      <form
        className="mobile-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="mobile-field">
          <span>{t("tasks.titleLabel")}</span>
          <input
            className="input"
            type="text"
            value={title}
            placeholder={t("tasks.titlePlaceholder")}
            onChange={(event) => setTitle(event.currentTarget.value)}
          />
          <QuickAddChips parts={quick.parts} onRemove={quick.dismiss} />
        </label>
        <label className="mobile-field">
          <span>{t("tasks.dueLabel")}</span>
          <input
            className="input"
            type="date"
            value={dueDate}
            aria-label={t("tasks.dueAria")}
            onChange={(event) => setDueDate(event.currentTarget.value)}
          />
        </label>
        <SaveMessage failed={failed} />
        <div className="mobile-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || title.trim() === ""}
          >
            {busy ? t("notes.saving") : t("tasks.add")}
          </button>
        </div>
      </form>
    </MobileScreen>
  );
}
