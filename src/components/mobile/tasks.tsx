// The phone's Tasks screen and its create form.

import { useCallback, useState } from "react";
import { tasksRepo } from "../../data/app.ts";
import { todayLocal } from "../../lib/dates.ts";
import { formatDate } from "../../lib/format.ts";
import { quickAddReminderAt } from "../../lib/quickAdd.ts";
import type { TaskRow } from "../../lib/types.ts";
import { EmptyState } from "../EmptyState.tsx";
import { QuickAddChips, useQuickAdd } from "../QuickAddChips.tsx";
import { useToast } from "../Toast.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import { LoadMessage, useLoad } from "./common.tsx";
import { RemindersPanel } from "./reminders.tsx";

export function TasksScreen({ onCompose }: { onCompose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const load = useCallback(() => tasksRepo.listTasks(true), []);
  const { data, failed, reload } = useLoad(load);
  const [busyId, setBusyId] = useState<number | null>(null);

  const toggle = async (task: TaskRow) => {
    setBusyId(task.id);
    try {
      await tasksRepo.toggleTask(task.id, task.done === 0);
      reload();
    } finally {
      setBusyId(null);
    }
  };

  const tasks = data ?? [];
  const open = tasks.filter((task) => task.done === 0);
  const done = tasks.filter((task) => task.done === 1);

  return (
    <section className="mobile-page">
      <p className="mobile-section-kicker">{t("tasks.title")}</p>
      <div className="mobile-actions">
        <button type="button" className="btn btn-primary" onClick={onCompose}>
          {t("tasks.newTask")}
        </button>
      </div>
      <LoadMessage failed={failed} />
      {data !== null && open.length === 0 ? (
        <EmptyState>{t("tasks.empty")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("tasks.openAria")}>
        {open.map((task) => (
          <li key={task.id}>
            <label className="mobile-row">
              <input
                type="checkbox"
                checked={false}
                disabled={busyId === task.id}
                aria-label={t("mobile.markDoneOf", { title: task.title })}
                onChange={() => void toggle(task)}
              />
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
              </span>
            </label>
          </li>
        ))}
      </ul>
      {done.length > 0 ? (
        <>
          <p className="mobile-section-kicker">{t("tasks.completed")}</p>
          <ul className="mobile-list" aria-label={t("tasks.completed")}>
            {done.map((task) => (
              <li key={task.id}>
                <label className="mobile-row is-done">
                  <input
                    type="checkbox"
                    checked
                    disabled={busyId === task.id}
                    aria-label={t("mobile.markNotDoneOf", {
                      title: task.title,
                    })}
                    onChange={() => void toggle(task)}
                  />
                  <span className="mobile-row-text">{task.title}</span>
                </label>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <RemindersPanel />
    </section>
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
            // reason to claim the task failed.
          }
        }
      }
      toast.success(t("tasks.added"), {
        label: t("common.undo"),
        run: () => {
          void tasksRepo
            .deleteTask(id)
            .catch(() => toast.error(t("common.somethingWentWrong")));
        },
      });
      quick.reset();
      onDone();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mobile-page">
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
        <LoadMessage failed={failed} />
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
    </section>
  );
}
