// Instruction text lives behind a section's "?" (HelpTip), not inline.
//
// The hint keys are read from the catalogue itself rather than hard-coded, so a
// hint added later is covered by this test the moment it is translated. Only a
// `<HelpTip … />` block may mention one: the component is the one place that
// renders it, which is what keeps the UI free of machine-written paragraphs.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { en } from "../lib/i18n/catalogues.ts";

const HINT_KEYS = Object.keys(en).filter((key) => key.endsWith("Hint"));

const source = (relative: string) =>
  readFileSync(new URL(relative, import.meta.url), "utf8");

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
    HINT_KEYS.length >= 13,
    // The tree carries 13 (the prompt's `capture.hint` is not in this tree).
    `expected at least 13 *Hint keys, saw ${HINT_KEYS.length}`,
  );
});

test("Settings renders no hint text outside HelpTip", () => {
  for (const file of [
    "../pages/SettingsPage.tsx",
    "../components/WaterSettingsSection.tsx",
  ]) {
    assert.deepEqual(
      strayHintKeys(source(file)),
      [],
      `${file} must render *Hint text only through HelpTip`,
    );
  }
});
