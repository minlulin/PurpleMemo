// The shared-text bound: what a captured share keeps, and whether it says a
// cut happened. The native slot applies the same number, so the Kotlin file is
// read here rather than trusted to stay in step by hand.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  boundSharedText,
  MAX_SHARED_TEXT_CHARS,
  type SharedText,
} from "./android-share.ts";

function ofLength(length: number): string {
  return "x".repeat(length);
}

test("a share exactly at the cap is kept whole", () => {
  const bounded = boundSharedText(ofLength(MAX_SHARED_TEXT_CHARS));
  assert.ok(bounded !== null);
  assert.equal(bounded.text.length, MAX_SHARED_TEXT_CHARS);
  assert.equal(bounded.truncated, false);
});

test("a share over the cap is cut to it and reported", () => {
  const bounded = boundSharedText(ofLength(MAX_SHARED_TEXT_CHARS + 5));
  assert.ok(bounded !== null);
  assert.equal(bounded.text.length, MAX_SHARED_TEXT_CHARS);
  assert.equal(bounded.truncated, true);
});

test("an empty slot, an empty string and whitespace parse to nothing", () => {
  for (const raw of [null, undefined, "", "   \n\t "]) {
    assert.equal(boundSharedText(raw), null);
  }
});

test("surrounding whitespace is trimmed before the bound is measured", () => {
  const bounded = boundSharedText(`  ${ofLength(10)}  `);
  assert.deepEqual(bounded, { text: ofLength(10), truncated: false });
});

test("native's cut is reported even when the kept text fills the cap", () => {
  // Native stores exactly the cap, so length alone cannot tell a full share
  // from a cut one; its flag is the only evidence.
  const bounded: SharedText | null = boundSharedText(
    ofLength(MAX_SHARED_TEXT_CHARS),
    true,
  );
  assert.ok(bounded !== null);
  assert.equal(bounded.truncated, true);
});

test("the Kotlin slot keeps the same 32 KiB bound", () => {
  const source = readFileSync(
    new URL(
      "../../src-tauri/gen/android/app/src/main/java/com/minlulin/purplememo/ShareIntake.kt",
      import.meta.url,
    ),
    "utf8",
  );
  const declared = /MAX_TEXT_CHARS\s*=\s*(\d+)\s*\*\s*(\d+)/.exec(source);
  assert.ok(declared !== null, "ShareIntake.MAX_TEXT_CHARS not found");
  assert.equal(
    Number(declared[1]) * Number(declared[2]),
    MAX_SHARED_TEXT_CHARS,
    "the phone slot and the webview must bound a share at the same size",
  );
});

test("share accept, take and reset-clear are serialized and clear the whole file", () => {
  const source = readFileSync(
    new URL(
      "../../src-tauri/gen/android/app/src/main/java/com/minlulin/purplememo/ShareIntake.kt",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(source, /private val lock = Any\(\)/);
  for (const name of ["clearAll", "accept", "take", "takeTruncated"]) {
    assert.match(
      source,
      new RegExp(`fun ${name}\\([\\s\\S]{0,700}?synchronized\\(lock\\)`),
      `${name} must hold the share lock`,
    );
  }
  assert.match(source, /store\.edit\(\)\.clear\(\)\.commit\(\)/);
});
