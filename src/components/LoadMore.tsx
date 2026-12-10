// The one control that grows a browse list's page (audit M8).
//
// The pages ask their repo for `LIST_PAGE_SIZE` rows and render this below the
// list. A short read means the list is complete, so the button hides itself;
// a full page shows it, and pressing it raises the cap by one page. Rows are
// never dropped — only the first read is bounded.

import { useT } from "./useTranslation.ts";

export function LoadMore({
  shown,
  limit,
  onMore,
}: {
  /** Rows the list is currently showing. */
  shown: number;
  /** The cap the last read asked for. */
  limit: number;
  onMore: () => void;
}) {
  const t = useT();
  // A page that came back short is the whole list: nothing more to ask for.
  if (shown < limit) return null;
  return (
    <div className="load-more">
      <button type="button" className="btn" onClick={onMore}>
        {t("common.showMore")}
      </button>
    </div>
  );
}
