// The two markdown editors announce once the writing settles, never per key.
//
// Audit M11 (docs/history/Ember_Audit.md): both previews were live regions, and
// a preview re-renders on every keystroke, so a screen reader read the whole
// note or entry again for each letter typed. The fix made the previews plain
// regions and moved the good news — the word count, the unsaved state — into
// one hidden `role="status"` region fed by `useSettledMessage`.
//
// Nothing else pins that shape: a later `aria-live` added back to a preview
// would look like a accessibility improvement and would silently return the
// noise. So this file reads the two pages and the hook, the same way the other
// page guards do — there is no render harness here, and the property being
// pinned is textual.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

const EDITORS = ["pages/NotesPage.tsx", "pages/JournalPage.tsx"] as const;

test("no editor page carries a live region of its own", () => {
  for (const page of EDITORS) {
    const source = read(page);
    assert.doesNotMatch(
      source,
      /aria-live/,
      `${page} has an aria-live region again — the preview re-announces every keystroke`,
    );
    // `aria-atomic` and `aria-relevant` only mean something on a live region;
    // finding one without the other is the shape a partial revert leaves.
    assert.doesNotMatch(
      source,
      /aria-atomic|aria-relevant/,
      `${page} has a live-region attribute`,
    );
  }
});

test("each editor announces through the settled message, not the preview", () => {
  for (const page of EDITORS) {
    const source = read(page);
    assert.match(
      source,
      /import \{ useSettledMessage \} from "\.\.\/lib\/useSettledMessage\.ts";/,
      `${page} must take the announcement from the shared hook`,
    );
    assert.match(
      source,
      /const announcement = useSettledMessage\(/,
      `${page} has no settled announcement`,
    );
    assert.match(
      source,
      /<span className="visually-hidden" role="status">\s*\{announcement\}\s*<\/span>/,
      `${page} must render the settled message in the one hidden status region`,
    );
    // One hidden status region, not one per pane: the word count and the
    // unsaved badge are visible text, and a status role on either would
    // announce per key. A page may carry other status regions (Journal's
    // missing-entry alert is one); the announcement has exactly one.
    const hiddenStatus = [
      ...source.matchAll(/className="visually-hidden" role="status"/g),
    ].length;
    assert.equal(
      hiddenStatus,
      1,
      `${page} renders ${hiddenStatus} hidden status regions; the announcement lives in exactly one`,
    );
    assert.doesNotMatch(
      source,
      /className="editor-word-count" role="status"/,
      `${page} made the word count a live region again`,
    );
  }
});

test("the settled message waits for the writing to stop", () => {
  const hook = read("lib/useSettledMessage.ts");
  // The delay is the point: a message that changes per keystroke is the same
  // noise in a smaller place.
  assert.match(
    hook,
    /export const ANNOUNCE_DELAY_MS = \d+;/,
    "the delay constant is gone",
  );
  assert.match(hook, /setTimeout\(/, "the hook announces immediately");
  assert.match(
    hook,
    /clearTimeout\(/,
    "a keystroke must cancel the pending announcement",
  );
  assert.match(
    hook,
    /if \(message === settled\) return;/,
    "an unchanged message must not re-announce",
  );
});
