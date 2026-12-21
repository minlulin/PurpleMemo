// First-run order (owner decision): desktop shows language + theme BEFORE
// the PIN form; every lock screen keeps the language picker while locked.
// Components cannot mount under node --test, so the shape is pinned by
// reading the source, like submit-guards.test.ts.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(
  new URL("./LockScreens.tsx", import.meta.url),
  "utf8",
);

test("desktop setup starts on the welcome step, phone on the PIN step", () => {
  assert.match(source, /isAndroidPlatform\(\) \? "pin" : "welcome"/);
});

test("welcome step offers language and theme, then continues to PIN", () => {
  const welcome = source.slice(source.indexOf('step === "welcome"'));
  assert.ok(welcome.indexOf("<LockLanguage />") >= 0);
  assert.ok(welcome.indexOf("THEMES.map") >= 0);
  assert.ok(welcome.indexOf('setStep("pin")') >= 0);
  // Theme applies immediately and persists device-locally.
  assert.match(source, /document\.documentElement\.dataset\.theme = next/);
  assert.match(source, /settingsRepo\.setTheme\(next\)/);
});

test("lock screens keep the language picker while locked", () => {
  // Setup, unreadable, PIN and forgot-PIN screens each render it.
  assert.equal(source.split("<LockLanguage />").length - 1, 5);
  // Language only: the picker never touches PIN material.
  const picker = source.slice(
    source.indexOf("function LockLanguage"),
    source.indexOf("function resetProblemText"),
  );
  assert.ok(!/pinHash|verifyPin|setManyJSON/.test(picker));
});
