// The phone's Trash: what this phone deleted, with restore and permanent
// delete through the shared trash repo. `trash_items` is device-local, so the
// list holds this phone's deletions only.

import { useCallback, useRef, useState } from "react";
import { trashRepo } from "../../data/app.ts";
import { addDays } from "../../lib/dates.ts";
import { errText } from "../../lib/errors.ts";
import { formatDate, formatDateTime, formatNumber } from "../../lib/format.ts";
import type { MessageKey } from "../../lib/i18n.ts";
import { LIST_PAGE_SIZE, moreRows } from "../../lib/paging.ts";
import {
  TRASH_MAX_ITEMS,
  TRASH_RETENTION_DAYS,
  type TrashListItem,
} from "../../lib/trash.ts";
import { ConfirmButton } from "../ConfirmButton.tsx";
import { EmptyState } from "../EmptyState.tsx";
import { HelpTip } from "../HelpTip.tsx";
import { useToast } from "../Toast.tsx";
import { useLocale, useT } from "../useTranslation.ts";
import {
  LoadingMessage,
  LoadMessage,
  SaveMessage,
  useLoad,
} from "./common.tsx";

import { MobileScreen } from "./ui.tsx";

const TYPE_LABELS: Record<TrashListItem["entity_type"], MessageKey> = {
  note: "trash.type.note",
  task: "trash.type.task",
  contact: "trash.type.contact",
  memory: "trash.type.memory",
  journal_entry: "trash.type.journalEntry",
  shopping_list: "trash.type.shoppingList",
  shopping_item: "trash.type.shoppingItem",
  wallet: "trash.type.wallet",
  income_category: "trash.type.incomeCategory",
  expense_category: "trash.type.expenseCategory",
  income_entry: "trash.type.incomeEntry",
  expense_entry: "trash.type.expenseEntry",
  transfer: "trash.type.transfer",
  schedule: "trash.type.schedule",
  schedule_draft: "trash.type.scheduleDraft",
  entry_rule: "trash.type.entryRule",
  entry_split: "trash.type.entrySplit",
  category_target: "trash.type.categoryTarget",
  shop: "trash.type.shop",
  job: "trash.type.job",
  job_payment: "trash.type.jobPayment",
  loan: "trash.type.loan",
  loan_repayment: "trash.type.loanRepayment",
};

export function TrashScreen() {
  const t = useT();
  const locale = useLocale();
  const toast = useToast();
  const [limit, setLimit] = useState(LIST_PAGE_SIZE);
  // The total rides with the page: bulk restore/empty act on every row,
  // so their confirmations state `total`, never the page length.
  const load = useCallback(async () => {
    const [items, total] = await Promise.all([
      trashRepo.list(limit),
      trashRepo.count(),
    ]);
    return { items, total };
  }, [limit]);
  const { data, failed, loading, reload } = useLoad(load);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const items = data?.items ?? [];
  const total = data?.total ?? null;

  const run = async (
    id: number,
    action: () => Promise<void>,
    message: string,
  ) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(id);
    setError(null);
    try {
      await action();
      reload();
      toast.success(message);
    } catch (cause) {
      setError(errText(cause));
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  };

  const runBulk = async (action: () => Promise<void>, message: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBulkBusy(true);
    setError(null);
    try {
      await action();
      reload();
      toast.success(message);
    } catch (cause) {
      setError(errText(cause));
    } finally {
      busyRef.current = false;
      setBulkBusy(false);
    }
  };

  const expiresOn = (deletedAt: string) =>
    formatDate(locale, addDays(deletedAt.slice(0, 10), TRASH_RETENTION_DAYS));

  return (
    <MobileScreen>
      <div className="mobile-help-row">
        <HelpTip
          text={t("trash.subtitle", {
            days: TRASH_RETENTION_DAYS,
            max: formatNumber(locale, TRASH_MAX_ITEMS),
          })}
        />
      </div>
      <p className="mobile-note">{t("mobile.trash.deviceOnly")}</p>
      {total !== null && total > 0 ? (
        <div className="mobile-action-stack">
          <ConfirmButton
            className="btn"
            what={t("trash.restoreAll")}
            confirmLabel={t("trash.restoreAllWhat", { count: total })}
            disabled={busyId !== null || bulkBusy}
            onConfirm={() =>
              runBulk(() => trashRepo.restoreAll(), t("trash.restoredAll"))
            }
          >
            {t("trash.restoreAll")}
          </ConfirmButton>
          <ConfirmButton
            className="btn btn-danger"
            what={t("trash.emptyTrash")}
            confirmLabel={t("trash.emptyTrashWhat", { count: total })}
            disabled={busyId !== null || bulkBusy}
            onConfirm={() =>
              runBulk(() => trashRepo.emptyAll(), t("trash.emptied"))
            }
          >
            {t("trash.emptyTrash")}
          </ConfirmButton>
        </div>
      ) : null}
      <LoadingMessage loading={loading && data === null} />
      <LoadMessage failed={failed} onRetry={reload} />
      <SaveMessage failed={error !== null} />
      {data !== null && items.length === 0 ? (
        <EmptyState>{t("trash.empty")}</EmptyState>
      ) : null}
      <ul className="mobile-list" aria-label={t("trash.title")}>
        {items.map((item) => (
          <li key={item.id} className="mobile-card">
            <p className="mobile-card-title">
              {item.titleKey !== null ? t(item.titleKey) : item.title}
            </p>
            {item.conflict ? (
              <p className="mobile-card-body">
                {item.conflict.label} ·{" "}
                {t("trash.conflictWon", {
                  value:
                    item.conflict.wonKey !== null
                      ? t(item.conflict.wonKey)
                      : item.conflict.won,
                })}
              </p>
            ) : null}
            <p className="mobile-card-meta">
              {t("trash.deletedAtExpires", {
                type: t(TYPE_LABELS[item.entity_type]),
                date: formatDateTime(locale, item.deleted_at),
                expires: expiresOn(item.deleted_at),
              })}
            </p>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={busyId !== null || bulkBusy}
                onClick={() =>
                  void run(
                    item.id,
                    () => trashRepo.restore(item.id),
                    t("trash.restored"),
                  )
                }
              >
                {t("trash.restore")}
              </button>
              <ConfirmButton
                className="btn btn-ghost"
                what={t("trash.deleteWhat")}
                disabled={busyId !== null || bulkBusy}
                onConfirm={() =>
                  run(
                    item.id,
                    () => trashRepo.removePermanently(item.id),
                    t("trash.permanentlyDeleted"),
                  )
                }
              >
                {t("trash.deletePermanently")}
              </ConfirmButton>
            </div>
          </li>
        ))}
      </ul>
      {items.length >= limit ? (
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => setLimit(moreRows(limit))}
        >
          {t("common.showMore")}
        </button>
      ) : null}
    </MobileScreen>
  );
}
