import { useCallback, useEffect, useMemo, useState } from "react";
import { savedFiltersRepo, searchMobileWorkspace } from "../../data/app.ts";
import type { SearchGroup, SearchResult } from "../../lib/globalSearch.ts";
import type { MessageKey } from "../../lib/i18n.ts";
import { MOBILE_SEARCH_TYPES } from "../../lib/mobileSearch.ts";
import type { SavedFilter, SavedFilterType } from "../../lib/savedFilters.ts";
import {
  SEARCH_DEBOUNCE_MS,
  type SearchEntitySpec,
} from "../../lib/searchContract.ts";
import { parseSearchInput } from "../../lib/searchOperators.ts";
import { searchStateKey } from "../../lib/searchState.ts";
import { HelpTip } from "../HelpTip.tsx";
import { HighlightedText } from "../HighlightedText.tsx";
import { IconFilter, IconSearch } from "../icons.tsx";
import { SavedFiltersBar } from "../SavedFiltersBar.tsx";
import { useT } from "../useTranslation.ts";
import { MobileSheet } from "./ui.tsx";

/** The type control the phone may use: its allowlist, or every type it sees. */
type MobileType =
  | Extract<SavedFilterType, "all">
  | (typeof MOBILE_SEARCH_TYPES)[number];

/** Contract types read as full nouns, not as the sidebar's section names. */
const TYPE_LABELS: Record<SearchEntitySpec["type"], MessageKey> = {
  note: "search.type.note",
  task: "search.type.task",
  contact: "search.type.contact",
  journal: "search.type.journal",
  memory: "search.type.memory",
  job: "search.type.job",
  payable: "search.type.payable",
  loan: "search.type.loan",
  shopping_item: "search.type.shoppingItem",
};

/** Saved searches the phone can run: all types, or one it is allowed to see. */
function isMobileFilter(filter: SavedFilter): boolean {
  if (filter.entityType === "all") return true;
  return (MOBILE_SEARCH_TYPES as readonly string[]).includes(filter.entityType);
}

function isMobileType(value: SavedFilterType): value is MobileType {
  return (
    value === "all" ||
    (MOBILE_SEARCH_TYPES as readonly string[]).includes(value)
  );
}

/** Search scoped to the entities the phone may see; results open on tap. */
export function MobileSearch({
  onOpenResult,
}: {
  onOpenResult?: (result: SearchResult) => void;
}) {
  const t = useT();
  const [term, setTerm] = useState("");
  const [type, setType] = useState<MobileType>("all");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const [includeInactive, setIncludeInactive] = useState(false);
  const [groups, setGroups] = useState<SearchGroup[]>([]);
  const [savedFilters, setSavedFilters] = useState<SavedFilter[]>([]);
  const [savedFiltersFailed, setSavedFiltersFailed] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);

  const reloadSavedFilters = useCallback(async () => {
    setSavedFiltersFailed(false);
    try {
      setSavedFilters(await savedFiltersRepo.list());
    } catch {
      setSavedFilters([]);
      setSavedFiltersFailed(true);
    }
  }, []);

  useEffect(() => {
    void reloadSavedFilters();
  }, [reloadSavedFilters]);

  const rangeReversed = since !== "" && until !== "" && since > until;

  useEffect(() => {
    const input = term.trim();
    if (input === "" || rangeReversed) {
      setGroups([]);
      setSearching(false);
      setSearchFailed(false);
      return;
    }
    setSearching(true);
    setSearchFailed(false);
    let cancelled = false;
    const timer = setTimeout(() => {
      searchMobileWorkspace(input, {
        types: type === "all" ? undefined : [type],
        since: since || undefined,
        until: until || undefined,
        includeInactive,
      })
        .then((found) => {
          if (!cancelled) {
            setGroups(found);
            setSearching(false);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setGroups([]);
            setSearching(false);
            setSearchFailed(true);
          }
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [term, type, since, until, includeInactive, rangeReversed]);

  const terms = useMemo(
    () => parseSearchInput(term).text.split(/\s+/).filter(Boolean),
    [term],
  );
  const results = groups.flatMap((group) => group.results);
  const mobileFilters = savedFilters.filter(isMobileFilter);
  const activeFilters =
    (type !== "all" ? 1 : 0) +
    (since !== "" ? 1 : 0) +
    (until !== "" ? 1 : 0) +
    (includeInactive ? 1 : 0);
  const filterLabel =
    activeFilters > 0
      ? t("mobile.search.filtersOn", { count: activeFilters })
      : t("mobile.search.filters");

  return (
    <div className="mobile-search">
      <div className="mobile-search-bar">
        <IconSearch className="icon" />
        <input
          id="mobile-search"
          className="mobile-search-input"
          type="search"
          value={term}
          aria-label={t("mobile.searchLabel")}
          placeholder={t("mobile.searchPlaceholder")}
          onChange={(event) => setTerm(event.currentTarget.value)}
        />
        <HelpTip text={t("mobile.searchHint")} />
        <button
          type="button"
          className={
            activeFilters > 0 ? "mobile-filter-btn is-on" : "mobile-filter-btn"
          }
          aria-label={filterLabel}
          aria-expanded={filtersOpen}
          onClick={() => setFiltersOpen(true)}
        >
          <IconFilter className="icon" />
          <span>{filterLabel}</span>
        </button>
      </div>

      {filtersOpen ? (
        <MobileSheet
          title={t("search.filters")}
          onClose={() => setFiltersOpen(false)}
        >
          <div className="mobile-form">
            <label className="mobile-field">
              <span>{t("search.type")}</span>
              <select
                className="input"
                value={type}
                onChange={(event) =>
                  setType(event.currentTarget.value as MobileType)
                }
              >
                <option value="all">{t("search.allTypes")}</option>
                {MOBILE_SEARCH_TYPES.map((value) => (
                  <option key={value} value={value}>
                    {t(TYPE_LABELS[value])}
                  </option>
                ))}
              </select>
            </label>
            <label className="mobile-field">
              <span>{t("search.from")}</span>
              <input
                className="input"
                type="date"
                value={since}
                onChange={(event) => setSince(event.currentTarget.value)}
              />
            </label>
            <label className="mobile-field">
              <span>{t("search.through")}</span>
              <input
                className="input"
                type="date"
                value={until}
                onChange={(event) => setUntil(event.currentTarget.value)}
              />
            </label>
            <label className="check-label">
              <input
                type="checkbox"
                checked={includeInactive}
                onChange={(event) =>
                  setIncludeInactive(event.currentTarget.checked)
                }
              />
              <span>{t("search.includeInactive")}</span>
            </label>
          </div>

          <SavedFiltersBar
            filters={mobileFilters}
            loadFailed={savedFiltersFailed}
            onRetry={() => void reloadSavedFilters()}
            canSave={term.trim() !== ""}
            onApply={(filter) => {
              setTerm(filter.query);
              setType(
                isMobileType(filter.entityType) ? filter.entityType : "all",
              );
              setSince(filter.since);
              setUntil(filter.until);
              setIncludeInactive(filter.includeInactive);
              setFiltersOpen(false);
            }}
            onSave={async (name) => {
              await savedFiltersRepo.create({
                name,
                query: term,
                entityType: type,
                since,
                until,
                includeInactive,
              });
              await reloadSavedFilters();
            }}
            onRename={async (uid, name) => {
              await savedFiltersRepo.rename(uid, name);
              await reloadSavedFilters();
            }}
            onDelete={async (uid) => {
              await savedFiltersRepo.remove(uid);
              await reloadSavedFilters();
            }}
          />
        </MobileSheet>
      ) : null}

      {term.trim() === "" ? null : rangeReversed ? (
        <p className="mobile-error" role="alert">
          {t("search.rangeReversed")}
        </p>
      ) : searching ? (
        <p className="muted" role="status">
          {t("common.loading")}
        </p>
      ) : searchFailed ? (
        <p className="mobile-error" role="alert">
          {t("mobile.loadFailed")}
        </p>
      ) : results.length === 0 ? (
        <p className="muted">{t("mobile.searchNoResults")}</p>
      ) : (
        <ul className="mobile-list" aria-label={t("mobile.searchResultsAria")}>
          {results.map((result) => {
            const meta = [t(TYPE_LABELS[result.type])];
            const stateKey = searchStateKey(result.state);
            if (result.state !== null) {
              meta.push(stateKey === null ? result.state : t(stateKey));
            }
            return (
              <li key={`${result.type}-${result.id ?? result.dateKey}`}>
                <button
                  type="button"
                  className="mobile-card mobile-card-btn"
                  disabled={onOpenResult === undefined || result.id === null}
                  onClick={() => onOpenResult?.(result)}
                >
                  <span className="mobile-card-title">
                    <HighlightedText text={result.title} terms={terms} />
                  </span>
                  {result.excerpt !== null ? (
                    <span className="mobile-card-body">
                      <HighlightedText text={result.excerpt} terms={terms} />
                    </span>
                  ) : null}
                  <span className="mobile-card-meta">{meta.join(" · ")}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
