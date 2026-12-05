import { useCallback, useEffect, useMemo, useState } from "react";
import { savedFiltersRepo, searchMobileWorkspace } from "../../data/app.ts";
import type { SearchGroup } from "../../lib/globalSearch.ts";
import type { SavedFilter, SavedFilterType } from "../../lib/savedFilters.ts";
import { SEARCH_DEBOUNCE_MS } from "../../lib/searchContract.ts";
import { parseSearchInput } from "../../lib/searchOperators.ts";
import { HelpTip } from "../HelpTip.tsx";
import { HighlightedText } from "../HighlightedText.tsx";
import { SavedFiltersBar } from "../SavedFiltersBar.tsx";
import { useT } from "../useTranslation.ts";

/** The type control the phone may use: its allowlist, or every type it sees. */
type MobileType = Extract<SavedFilterType, "all" | "note" | "task">;

/** Saved searches the phone can run: all types, or one it is allowed to see. */
function isMobileFilter(filter: SavedFilter): boolean {
  return (
    filter.entityType === "all" ||
    filter.entityType === "note" ||
    filter.entityType === "task"
  );
}

/** Search scoped to the two entities the phone may see. */
export function MobileSearch() {
  const t = useT();
  const [term, setTerm] = useState("");
  const [type, setType] = useState<MobileType>("all");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  const [includeInactive, setIncludeInactive] = useState(false);
  const [groups, setGroups] = useState<SearchGroup[]>([]);
  const [savedFilters, setSavedFilters] = useState<SavedFilter[]>([]);

  const reloadSavedFilters = useCallback(async () => {
    try {
      setSavedFilters(await savedFiltersRepo.list());
    } catch {
      setSavedFilters([]);
    }
  }, []);

  useEffect(() => {
    void reloadSavedFilters();
  }, [reloadSavedFilters]);

  useEffect(() => {
    const input = term.trim();
    if (input === "") {
      setGroups([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      searchMobileWorkspace(input, {
        types: type === "all" ? undefined : [type],
        since: since || undefined,
        until: until || undefined,
        includeInactive,
      })
        .then((found) => {
          if (!cancelled) setGroups(found);
        })
        .catch(() => {
          if (!cancelled) setGroups([]);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [term, type, since, until, includeInactive]);

  const terms = useMemo(
    () => parseSearchInput(term).text.split(/\s+/).filter(Boolean),
    [term],
  );
  const results = groups.flatMap((group) => group.results);
  const mobileFilters = savedFilters.filter(isMobileFilter);

  return (
    <div className="mobile-quick">
      <div className="mobile-section-head">
        <label className="mobile-quick-label" htmlFor="mobile-search">
          {t("mobile.searchLabel")}
        </label>
        <HelpTip text={t("mobile.searchHint")} />
      </div>
      <input
        id="mobile-search"
        className="input"
        type="search"
        value={term}
        placeholder={t("mobile.searchPlaceholder")}
        onChange={(event) => setTerm(event.currentTarget.value)}
      />

      <SavedFiltersBar
        filters={mobileFilters}
        canSave={term.trim() !== ""}
        onApply={(filter) => {
          setTerm(filter.query);
          setType(
            filter.entityType === "note" || filter.entityType === "task"
              ? filter.entityType
              : "all",
          );
          setSince(filter.since);
          setUntil(filter.until);
          setIncludeInactive(filter.includeInactive);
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

      {term.trim() === "" ? null : results.length === 0 ? (
        <p className="muted">{t("mobile.searchNoResults")}</p>
      ) : (
        <ul className="mobile-list" aria-label={t("mobile.searchResultsAria")}>
          {results.map((result) => (
            <li key={`${result.type}-${result.id}`} className="mobile-card">
              <p className="mobile-card-title">
                <HighlightedText text={result.title} terms={terms} />
              </p>
              {result.excerpt !== null ? (
                <p className="mobile-card-body">
                  <HighlightedText text={result.excerpt} terms={terms} />
                </p>
              ) : null}
              <p className="mobile-card-meta">
                {t(
                  result.type === "task"
                    ? "search.type.task"
                    : "search.type.note",
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
