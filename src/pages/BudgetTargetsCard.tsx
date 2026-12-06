// Monthly plans (schema v23), as the Limits view renders them: what each
// category should cost, what is still needed this month, a save-by date spread
// into a monthly amount, and moving money between two plans — which adjusts
// TARGETS only and writes no entry (owner decision D1).
//
// Editing lives on the desktop: the phone reads a plan and checks progress,
// and its own screen does not carry this form.

import { useCallback, useEffect, useState } from "react";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { HelpTip } from "../components/HelpTip.tsx";
import { IconBudget } from "../components/icons.tsx";
import { useT } from "../components/useTranslation.ts";
import { budgetRepo } from "../data/app.ts";
import { type TargetStatus, targetStatuses } from "../lib/budget.ts";
import { isValidISODate, shiftYearMonth } from "../lib/dates.ts";
import { errText } from "../lib/errors.ts";
import { formatMMK, parseMMK } from "../lib/money.ts";
import type { CategoryTargetRow, ExpenseCategoryRow } from "../lib/types.ts";

export function TargetsCard({ yearMonth }: { yearMonth: string }) {
  const t = useT();
  const [targets, setTargets] = useState<CategoryTargetRow[]>([]);
  const [cats, setCats] = useState<ExpenseCategoryRow[]>([]);
  const [statuses, setStatuses] = useState<TargetStatus[]>([]);
  const [drafts, setDrafts] = useState<Map<number, string>>(new Map());
  const [rolloverOn, setRolloverOn] = useState<Set<number>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [goalCategory, setGoalCategory] = useState<number | "">("");
  const [goalAmount, setGoalAmount] = useState("");
  const [goalDate, setGoalDate] = useState("");
  const [moveFrom, setMoveFrom] = useState<number | "">("");
  const [moveTo, setMoveTo] = useState<number | "">("");
  const [moveAmount, setMoveAmount] = useState("");

  const refresh = useCallback(async (ym: string) => {
    try {
      const [rows, list, thisMonth, prevMonth] = await Promise.all([
        budgetRepo.listTargets(),
        budgetRepo.listExpenseCategories(),
        budgetRepo.monthlySummary(ym),
        budgetRepo.monthlySummary(shiftYearMonth(ym, -1)),
      ]);
      setTargets(rows);
      setCats(list);
      setStatuses(
        targetStatuses(
          rows,
          thisMonth.expenseByCategory,
          prevMonth.expenseByCategory,
          ym,
        ),
      );
      setRolloverOn(
        new Set(
          rows
            .filter((row) => row.rollover === 1)
            .map((row) => row.category_id),
        ),
      );
      setError(null);
    } catch (e) {
      setError(errText(e));
    }
  }, []);

  useEffect(() => {
    void refresh(yearMonth);
  }, [yearMonth, refresh]);

  const catName = (id: number): string =>
    cats.find((c) => c.id === id)?.name ?? "—";
  /** Only a monthly plan has a stored amount to move money out of. */
  const moveOptions = targets.filter((row) => row.target_cents !== null);

  const setPlan = async (categoryId: number) => {
    const cents = parseMMK(drafts.get(categoryId) ?? "");
    if (cents === null || cents <= 0) return;
    try {
      await budgetRepo.setTarget({
        categoryId,
        targetCents: cents,
        rollover: rolloverOn.has(categoryId),
      });
      await refresh(yearMonth);
    } catch (e) {
      setError(errText(e));
    }
  };

  const saveGoal = async () => {
    if (goalCategory === "") return;
    const cents = parseMMK(goalAmount);
    if (cents === null || cents <= 0 || !isValidISODate(goalDate)) {
      setError(t("budget.targets.goalIncomplete"));
      return;
    }
    try {
      await budgetRepo.setTarget({
        categoryId: goalCategory,
        goalCents: cents,
        goalDate,
      });
      setGoalAmount("");
      setGoalDate("");
      setGoalCategory("");
      await refresh(yearMonth);
    } catch (e) {
      setError(errText(e));
    }
  };

  const move = async () => {
    if (moveFrom === "" || moveTo === "") return;
    const cents = parseMMK(moveAmount);
    if (cents === null || cents <= 0) return;
    try {
      await budgetRepo.moveTarget(cents, moveFrom, moveTo);
      setMoveAmount("");
      await refresh(yearMonth);
    } catch (e) {
      setError(errText(e));
    }
  };

  const remove = async (categoryId: number) => {
    try {
      await budgetRepo.deleteTarget(categoryId);
      await refresh(yearMonth);
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <section
      aria-label={t("budget.targets.title")}
      className="surface-card budget-targets"
    >
      <div className="dash-card-head">
        <div className="dash-card-title">
          <IconBudget className="icon" />
          <h2 className="side-heading">{t("budget.targets.title")}</h2>
          <HelpTip text={t("budget.targets.hint")} />
        </div>
        <span className="badge">{statuses.length}</span>
      </div>
      {error ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}
      {statuses.length === 0 ? (
        <p className="muted">{t("budget.targets.empty")}</p>
      ) : (
        <ul className="budget-list">
          {statuses.map((row) => {
            const percent =
              row.planCents > 0
                ? Math.round(
                    ((row.planCents - row.neededCents) / row.planCents) * 100,
                  )
                : 100;
            return (
              <li key={row.categoryId} className="limit-row">
                <div className="row-main">
                  <span className="limit-name">
                    {catName(row.categoryId)}
                    {row.rollover ? (
                      <span className="badge">
                        {t("budget.targets.rolloverBadge")}
                      </span>
                    ) : null}
                  </span>
                  <span className="muted figure">
                    {t("budget.targets.spentOfPlan", {
                      spent: formatMMK(row.planCents - row.neededCents),
                      plan: formatMMK(row.planCents),
                    })}
                  </span>
                  <div className="progress-track" aria-hidden="true">
                    <div
                      className={
                        row.neededCents < 0
                          ? "progress-fill is-danger"
                          : percent >= 80
                            ? "progress-fill is-warn"
                            : "progress-fill is-success"
                      }
                      style={{
                        width: `${Math.min(100, Math.max(0, percent))}%`,
                      }}
                    />
                  </div>
                  <span className="row-sub">
                    {row.neededCents >= 0
                      ? t("budget.targets.needed", {
                          amount: formatMMK(row.neededCents),
                        })
                      : t("budget.targets.over", {
                          amount: formatMMK(-row.neededCents),
                        })}
                    {row.goalMonthlyCents !== null
                      ? ` · ${t("budget.targets.goalMonthly", {
                          amount: formatMMK(row.goalMonthlyCents),
                        })}`
                      : ""}
                  </span>
                </div>
                <span className="inline-form">
                  <input
                    aria-label={t("budget.targets.planAria", {
                      name: catName(row.categoryId),
                    })}
                    inputMode="decimal"
                    placeholder={t("budget.targets.planPlaceholder")}
                    value={drafts.get(row.categoryId) ?? ""}
                    onChange={(e) => {
                      const next = new Map(drafts);
                      next.set(row.categoryId, e.target.value);
                      setDrafts(next);
                    }}
                  />
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={rolloverOn.has(row.categoryId)}
                      onChange={(e) => {
                        const next = new Set(rolloverOn);
                        if (e.target.checked) next.add(row.categoryId);
                        else next.delete(row.categoryId);
                        setRolloverOn(next);
                      }}
                    />{" "}
                    {t("budget.targets.rollover")}
                  </label>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={
                      parseMMK(drafts.get(row.categoryId) ?? "") === null
                    }
                    onClick={() => void setPlan(row.categoryId)}
                  >
                    {t("budget.targets.setPlan")}
                  </button>
                  <ConfirmButton
                    className="btn btn-ghost"
                    what={t("budget.targets.removeWhat", {
                      name: catName(row.categoryId),
                    })}
                    onConfirm={() => remove(row.categoryId)}
                  >
                    {t("budget.limits.remove")}
                  </ConfirmButton>
                </span>
              </li>
            );
          })}
        </ul>
      )}

      <div className="inline-form">
        <select
          aria-label={t("budget.targets.goalCategoryAria")}
          value={goalCategory}
          onChange={(e) =>
            setGoalCategory(e.target.value === "" ? "" : Number(e.target.value))
          }
        >
          <option value="">{t("budget.targets.goalCategory")}</option>
          {cats.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <input
          aria-label={t("budget.targets.goalAmountAria")}
          inputMode="decimal"
          placeholder={t("budget.targets.goalAmount")}
          value={goalAmount}
          onChange={(e) => setGoalAmount(e.target.value)}
        />
        <input
          type="date"
          aria-label={t("budget.targets.goalDateAria")}
          value={goalDate}
          onChange={(e) => setGoalDate(e.target.value)}
        />
        <button
          type="button"
          className="btn btn-primary"
          disabled={goalCategory === "" || (parseMMK(goalAmount) ?? 0) <= 0}
          onClick={() => void saveGoal()}
        >
          {t("budget.targets.saveGoal")}
        </button>
      </div>

      <div className="inline-form">
        <select
          aria-label={t("budget.targets.moveFromAria")}
          value={moveFrom}
          onChange={(e) =>
            setMoveFrom(e.target.value === "" ? "" : Number(e.target.value))
          }
        >
          <option value="">{t("budget.targets.moveFrom")}</option>
          {moveOptions.map((row) => (
            <option key={row.category_id} value={row.category_id}>
              {catName(row.category_id)}
            </option>
          ))}
        </select>
        <select
          aria-label={t("budget.targets.moveToAria")}
          value={moveTo}
          onChange={(e) =>
            setMoveTo(e.target.value === "" ? "" : Number(e.target.value))
          }
        >
          <option value="">{t("budget.targets.moveTo")}</option>
          {moveOptions.map((row) => (
            <option key={row.category_id} value={row.category_id}>
              {catName(row.category_id)}
            </option>
          ))}
        </select>
        <input
          aria-label={t("budget.targets.moveAmountAria")}
          inputMode="decimal"
          placeholder={t("budget.targets.moveAmount")}
          value={moveAmount}
          onChange={(e) => setMoveAmount(e.target.value)}
        />
        <button
          type="button"
          className="btn btn-primary"
          disabled={
            moveFrom === "" || moveTo === "" || (parseMMK(moveAmount) ?? 0) <= 0
          }
          onClick={() => void move()}
        >
          {t("budget.targets.moveAction")}
        </button>
      </div>
    </section>
  );
}
