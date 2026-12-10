/**
 * How many rows a browse list asks for at a time (Ember audit M8).
 *
 * The lists used to read every row in the table and render them in one go, so
 * a library that grew for a year made the first paint of Notes, Contacts,
 * Trash and Business slower every month with nothing bounding it.
 *
 * The cap grows, it does not hide: a page shows the first `LIST_PAGE_SIZE`
 * rows and one "Show more" button, and each press asks for more. Rows past the
 * cap are still reachable, which a bare `LIMIT` would not give without the
 * paging UI that goes with it.
 */
export const LIST_PAGE_SIZE = 50;

/** The next page's row cap: one page more than the current one. */
export function moreRows(limit: number): number {
  return limit + LIST_PAGE_SIZE;
}
