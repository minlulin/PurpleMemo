// Dialog contract: the shell's promise, pinned by reading the source.
//
// There is no jsdom in this project, so the focus trap cannot be exercised in
// a test (docs/GATE_LIMITS.md says so). What a text test CAN hold is the two
// things a later edit quietly drops: the modal attributes, and the link between
// each dialog and the heading that names it. A renamed heading id used to leave
// `aria-labelledby` pointing at nothing, and nothing failed.

import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url));

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(path);
    return entry.name.endsWith(".tsx") ? [path] : [];
  });
}

function read(rel: string): string {
  return readFileSync(join(SRC, rel), "utf8");
}

function quotedLabelledBy(source: string): string[] {
  return [
    ...source.matchAll(
      /(?:aria-labelledby|labelledBy)\s*=\s*(?:"([^"]+)"|'([^']+)')/g,
    ),
  ].map((match) => match[1] ?? match[2] ?? "");
}

function idPattern(id: string): RegExp {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\bid\\s*=\\s*(?:"${escaped}"|'${escaped}')`);
}

function computedLabelledBy(source: string): string[] {
  return [
    ...source.matchAll(
      /(?:aria-labelledby|labelledBy)\s*=\s*\{\s*([A-Za-z_$][\w$]*)\s*\}/g,
    ),
  ].map((match) => match[1] ?? "");
}

test("the dialog shell keeps the modal contract", () => {
  const source = read("components/Dialog.tsx");
  // Announced as a modal and named by the caller's heading.
  assert.match(source, /role="dialog"/);
  assert.match(source, /aria-modal="true"/);
  assert.match(source, /aria-labelledby=\{labelledBy\}/);
  // Escape, the backdrop button, and focus returned to the opener.
  assert.match(source, /e\.key === "Escape"/);
  assert.match(source, /className="modal-dismiss"/);
  assert.match(source, /triggerRef\.current\?\.focus\(\)/);
});

test("phone dialogs trap Android back, locked ones re-trap it", () => {
  const source = read("components/Dialog.tsx");
  // Only the phone shell's history carries the marker; desktop pushes none.
  assert.match(source, /purpleMemoMobile !== true/);
  // Each dialog pushes a tagged duplicate entry and answers popstate.
  assert.match(source, /purpleMemoDialog: id/);
  assert.match(source, /addEventListener\("popstate", onPop\)/);
  // A locked dialog re-pushes its entry instead of closing on back.
  assert.match(source, /if \(lockedRef\.current\) \{/);
  // Only the topmost dialog answers, as with Escape.
  assert.match(
    source,
    /dialogStack\[dialogStack\.length - 1\] !== stackTokenRef\.current/,
  );
});

test("a dialog-to-dialog swap does not close the new dialog", () => {
  const source = read("components/Dialog.tsx");
  // Closing dialog A by button while dialog B opens in the same commit
  // (backup import's password → confirm) raced: A's cleanup history.back()
  // is async, executed after B pushed its entry, and popped B's entry —
  // B read the popstate as a back press and closed instantly. The guard:
  // landing on a history id no mounted dialog owns is that stale pop, so
  // B re-pushes its entry and stays; landing on a mounted dialog's id is
  // the genuine stacked back and still closes.
  assert.match(source, /const mountedDialogIds = new Set<number>\(\);/);
  assert.match(source, /mountedDialogIds\.add\(id\);/);
  assert.match(source, /mountedDialogIds\.delete\(id\);/);
  assert.match(
    source,
    /typeof landed === "number" && !mountedDialogIds\.has\(landed\)/,
  );
});

test("the FAB menu stacks above its scrim", () => {
  const css = read("styles/mobile.css");
  const zOf = (selector: string): number => {
    const block = css.match(
      new RegExp(`\\${selector} \\{[^}]*z-index: (\\d+)`),
    );
    assert.ok(block, `${selector} has no z-index`);
    return Number(block[1]);
  };
  const scrim = zOf(".mobile-sheet-scrim");
  assert.ok(zOf(".mobile-fab") > scrim, "FAB must sit above the scrim");
  assert.ok(
    zOf(".mobile-fab-list") > scrim,
    "FAB actions must sit above the scrim",
  );
});

test("every literal dialog label names an element in the same file", () => {
  const problems = tsxFiles(SRC).flatMap((file) => {
    const source = readFileSync(file, "utf8");
    const rel = relative(SRC, file).split(sep).join("/");
    return quotedLabelledBy(source)
      .filter((id) => !idPattern(id).test(source))
      .map((id) => `${rel}: labelledBy "${id}" has no id="${id}"`);
  });
  assert.deepEqual(problems, []);
});

test("a computed dialog label is the id the heading renders", () => {
  const problems = tsxFiles(SRC).flatMap((file) => {
    const source = readFileSync(file, "utf8");
    const rel = relative(SRC, file).split(sep).join("/");
    const computed =
      rel === "components/Dialog.tsx" ? [] : computedLabelledBy(source);
    return computed
      .filter((name) => !new RegExp(`id=\\{${name}\\}`).test(source))
      .map((name) => `${rel}: labelledBy={${name}} names no id={${name}}`);
  });
  assert.deepEqual(problems, []);
});
