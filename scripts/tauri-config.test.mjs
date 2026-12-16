/**
 * Pin for the main window's `additionalBrowserArgs`.
 *
 * Every reminder on desktop (task, water, medicine) is a WebView
 * `setInterval` poll, and close-to-tray hides the window. WebView2's default
 * suspend policy throttles and then pauses timers in a hidden window, so
 * without the three `--disable-background-*` flags an hourly reminder fires
 * once while the window is open and then goes silent in the tray.
 *
 * Setting `additionalBrowserArgs` replaces wry's defaults rather than adding
 * to them, so the default `--disable-features=` list must be re-included —
 * and in a single occurrence, because a second `--disable-features=` would
 * replace the first instead of extending it.
 *
 * Run with `node --test scripts/tauri-config.test.mjs`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const config = JSON.parse(
  readFileSync(
    new URL("../src-tauri/tauri.conf.json", import.meta.url),
    "utf8",
  ),
);
const mainWindow = config.app.windows.find((window) => window.label === "main");

test("the main window keeps its reminder timers running in the tray", () => {
  assert.ok(mainWindow, "the main window is configured");
  const args = mainWindow.additionalBrowserArgs ?? "";
  for (const flag of [
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
  ]) {
    assert.ok(args.includes(flag), `${flag} is set`);
  }
});

test("wry's default disabled features survive, in one occurrence", () => {
  const args = mainWindow?.additionalBrowserArgs ?? "";
  const occurrences = args.match(/--disable-features=/g) ?? [];
  assert.equal(occurrences.length, 1, "exactly one --disable-features=");
  for (const feature of ["msWebOOUI", "msPdfOOUI", "msSmartScreenProtection"]) {
    assert.ok(
      args.includes(`--disable-features=`) &&
        args
          .split("--disable-features=")[1]
          .split(" ")[0]
          .split(",")
          .includes(feature),
      `${feature} stays disabled`,
    );
  }
});
