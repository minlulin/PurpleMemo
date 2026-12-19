// Instruction text lives behind a section's "?" (HelpTip), not inline.
//
// The hint keys are read from the catalogue itself rather than hard-coded, so a
// hint added later is covered the moment it is translated. Only a
// `<HelpTip … />` block may mention one: the component is the one place that
// renders it, which is what keeps the UI free of machine-written paragraphs.
//
// A source test rather than a DOM one: the pages have no render harness, and
// the property being pinned is textual — which key is printed where.

import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { en } from "../lib/i18n/catalogues.ts";

/** `src/`, so the reported paths read like the repository's own. */
const SRC = dirname(dirname(fileURLToPath(import.meta.url)));

// Case-insensitive on purpose: most keys end in `Hint`, but `capture.hint`
// is lowercase — a case-sensitive filter let it stay inline (2026-12-03).
const HINT_KEYS = Object.keys(en).filter((key) =>
  key.toLowerCase().endsWith("hint"),
);

/**
 * A caller may hand a hint key to a component that renders it through HelpTip.
 * Nothing else is exempt — an entry here is a promise that the key reaches
 * HelpTip before it reaches a screen.
 */
const ALLOWLIST = new Map<string, string>([
  [
    "pages/ContactsPage.tsx",
    "passes contacts.importHint to ImportDialog as `fileHint`; ImportDialog renders it through HelpTip",
  ],
  [
    "components/mobile/dashboard.tsx",
    "passes dashboard.nowHint, mobile.dashboard.onThisDayHint and mobile.quickCaptureHint to MobileSection as `hint`; MobileSection renders it through HelpTip",
  ],
]);

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(path);
    return entry.name.endsWith(".tsx") ? [path] : [];
  });
}

/** Every self-closing `<HelpTip … />` block in a file, joined. */
function helpTipBlocks(text: string): string {
  return (text.match(/<HelpTip[\s\S]*?\/>/g) ?? []).join("\n");
}

/** Hint keys the file mentions outside a HelpTip block. */
function strayHintKeys(text: string): string[] {
  const inside = helpTipBlocks(text);
  return HINT_KEYS.filter(
    (key) => text.includes(`"${key}"`) && !inside.includes(`"${key}"`),
  );
}

test("the sweep sees the hint keys the catalogues carry", () => {
  assert.ok(
    // The tree carries 14 hint keys (13 `*Hint` plus lowercase `capture.hint`).
    HINT_KEYS.length >= 14,
    `expected at least 14 hint keys, saw ${HINT_KEYS.length}`,
  );
});

test("every *Hint key is rendered only through HelpTip", () => {
  const strays = tsxFiles(SRC)
    .map((file) => ({
      rel: relative(SRC, file).split(sep).join("/"),
      keys: strayHintKeys(readFileSync(file, "utf8")),
    }))
    .filter(({ keys }) => keys.length > 0)
    .filter(({ rel }) => !ALLOWLIST.has(rel))
    .map(({ rel, keys }) => `${rel}: ${keys.join(", ")}`);

  assert.deepEqual(
    strays,
    [],
    "hint text must be rendered through HelpTip, not inline",
  );
});

test("the allowlist names a file that still exists and still needs it", () => {
  for (const rel of ALLOWLIST.keys()) {
    const keys = strayHintKeys(
      readFileSync(join(SRC, ...rel.split("/")), "utf8"),
    );
    assert.ok(
      keys.length > 0,
      `${rel} no longer uses a hint outside HelpTip — remove its allowlist entry`,
    );
  }
});
