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

test("every literal dialog label names an element in the same file", () => {
  const problems = tsxFiles(SRC).flatMap((file) => {
    const source = readFileSync(file, "utf8");
    const rel = relative(SRC, file).split(sep).join("/");
    return [...source.matchAll(/labelledBy="([^"]+)"/g)]
      .map((match) => match[1])
      .filter((id) => !new RegExp(`id="${id}"`).test(source))
      .map((id) => `${rel}: labelledBy "${id}" has no id="${id}"`);
  });
  assert.deepEqual(problems, []);
});

test("a computed dialog label comes from useId and a rendered id", () => {
  const problems = tsxFiles(SRC).flatMap((file) => {
    const source = readFileSync(file, "utf8");
    const rel = relative(SRC, file).split(sep).join("/");
    if (!/labelledBy=\{\w+\}/.test(source)) return [];
    // The id must be generated, and the element it names must render it.
    const problems: string[] = [];
    if (!/useId\(\)/.test(source)) {
      problems.push(`${rel}: a computed labelledBy needs useId()`);
    }
    const ids = [...source.matchAll(/id=\{(\w+)\}/g)].map((m) => m[1]);
    if (ids.length === 0) problems.push(`${rel}: computed label has no id={…}`);
    return problems;
  });
  assert.deepEqual(problems, []);
});
