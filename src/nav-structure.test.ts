// Desktop navigation structure the owner settled: Settings lives in the
// sidebar foot (not buried in More tools), and the Dashboard header carries
// theme/language dropdowns instead of the redundant Notes/Journal buttons.
// Pinned by source, the same trick app-shortcuts.test.ts uses — node --test
// cannot mount the shell.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const APP = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const MORE = readFileSync(
  new URL("./pages/MorePage.tsx", import.meta.url),
  "utf8",
);
const DASHBOARD = readFileSync(
  new URL("./pages/DashboardPage.tsx", import.meta.url),
  "utf8",
);

test("Settings is a sidebar-foot item, not a More tools card", () => {
  const foot = APP.slice(APP.indexOf('className="sidebar-foot"'));
  assert.match(foot, /navigate\("settings"\)/);
  assert.match(foot, /data-shortcut="Ctrl\+,"/);
  assert.doesNotMatch(MORE, /key: "settings"/);
});

test("Dashboard header offers theme and language dropdowns", () => {
  assert.match(DASHBOARD, /aria-label=\{t\("settings\.theme"\)\}/);
  assert.match(DASHBOARD, /aria-label=\{t\("settings\.language"\)\}/);
  assert.doesNotMatch(DASHBOARD, /dashboard\.notesAction/);
  assert.doesNotMatch(DASHBOARD, /dashboard\.journalAction/);
});
