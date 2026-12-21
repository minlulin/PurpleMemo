// Saved searches, shown in the desktop search dialog and the phone's search.
//
// The row is shared by both surfaces: the same names, the same one-tap run,
// and the same rename/delete controls, so a filter saved on the desktop reads
// the same on the phone. The parent owns the repository and the current
// query; this component owns only the small form states (naming a new filter,
// renaming one) and the error line.

import { useState } from "react";
import { errText } from "../lib/errors.ts";
import type { SavedFilter } from "../lib/savedFilters.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { HelpTip } from "./HelpTip.tsx";
import { IconEdit, IconPlus, IconTrash } from "./icons.tsx";
import { useT } from "./useTranslation.ts";

interface SavedFiltersBarProps {
  filters: readonly SavedFilter[];
  /** True when the current query has something worth saving. */
  canSave: boolean;
  onApply: (filter: SavedFilter) => void;
  onSave: (name: string) => Promise<void>;
  onRename: (uid: string, name: string) => Promise<void>;
  onDelete: (uid: string) => Promise<void>;
  /** The read failed: say so in plain words instead of hiding the bar. */
  loadFailed?: boolean;
  onRetry?: () => void;
}

export function SavedFiltersBar({
  filters,
  canSave,
  onApply,
  onSave,
  onRename,
  onDelete,
  loadFailed = false,
  onRetry,
}: SavedFiltersBarProps) {
  const t = useT();
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (filters.length === 0 && !canSave && !loadFailed) return null;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (reason) {
      setError(errText(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="saved-filters" aria-label={t("search.savedFilters")}>
      <div className="saved-filters-head">
        <span className="saved-filters-label">{t("search.savedFilters")}</span>
        <HelpTip text={t("search.savedHint")} />
        {canSave && !naming ? (
          <button
            type="button"
            className="btn btn-ghost saved-filters-save"
            onClick={() => {
              setName("");
              setNaming(true);
            }}
          >
            <IconPlus className="icon" /> {t("search.saveCurrent")}
          </button>
        ) : null}
      </div>

      {naming ? (
        <form
          className="saved-filters-form"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await onSave(name);
              setNaming(false);
              setName("");
            });
          }}
        >
          <label>
            <span className="visually-hidden">{t("search.saveName")}</span>
            <input
              className="input"
              // biome-ignore lint/a11y/noAutofocus: the form exists only after the user asked to save
              autoFocus
              value={name}
              placeholder={t("search.savedNamePlaceholder")}
              maxLength={80}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn"
            disabled={busy || name.trim() === ""}
          >
            {t("search.save")}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => setNaming(false)}
          >
            {t("common.cancel")}
          </button>
        </form>
      ) : null}

      {filters.length > 0 ? (
        <ul className="saved-filters-list">
          {filters.map((filter) => (
            <li className="saved-filter" key={filter.uid}>
              {renaming === filter.uid ? (
                <form
                  className="saved-filter-rename"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void run(async () => {
                      await onRename(filter.uid, renameValue);
                      setRenaming(null);
                    });
                  }}
                >
                  <label>
                    <span className="visually-hidden">
                      {t("search.saveName")}
                    </span>
                    <input
                      className="input"
                      // biome-ignore lint/a11y/noAutofocus: rename was asked for by the click that opened this input
                      autoFocus
                      value={renameValue}
                      maxLength={80}
                      onChange={(event) => setRenameValue(event.target.value)}
                    />
                  </label>
                  <button
                    type="submit"
                    className="btn"
                    disabled={busy || renameValue.trim() === ""}
                  >
                    {t("search.save")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setRenaming(null)}
                  >
                    {t("common.cancel")}
                  </button>
                </form>
              ) : (
                <>
                  <button
                    type="button"
                    className="saved-filter-run"
                    aria-label={t("search.savedFilter", { name: filter.name })}
                    onClick={() => onApply(filter)}
                  >
                    {filter.name}
                  </button>
                  <button
                    type="button"
                    className="btn btn-icon"
                    aria-label={t("search.renameSaved", { name: filter.name })}
                    title={t("search.rename")}
                    onClick={() => {
                      setRenaming(filter.uid);
                      setRenameValue(filter.name);
                    }}
                  >
                    <IconEdit className="icon" />
                  </button>
                  <ConfirmButton
                    what={filter.name}
                    className="btn btn-icon"
                    aria-label={t("search.deleteSaved", { name: filter.name })}
                    title={t("common.delete")}
                    onConfirm={() => run(() => onDelete(filter.uid))}
                  >
                    <IconTrash className="icon" />
                  </ConfirmButton>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : null}

      {loadFailed ? (
        <div className="alert alert-error" role="alert">
          <span>{t("search.savedFiltersFailed")}</span>
          {onRetry !== undefined ? (
            <button type="button" className="btn" onClick={onRetry}>
              {t("common.tryAgain")}
            </button>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p className="alert alert-error" role="alert">
          {t("search.saveFailed", { error })}
        </p>
      ) : null}
    </section>
  );
}
