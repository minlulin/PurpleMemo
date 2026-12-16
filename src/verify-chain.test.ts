// Documentation gate: the README's verify chain must be the one that runs.
//
// The README describes `npm run verify` as a chain, and that chain drifted
// twice in one review: it listed `check-capabilities` before the Android APK
// steps, kept a script the gate no longer ran, and never learned about
// `check-advisories` when the audit step was added (review #11, 2026-12). A
// green gate does not notice that its own description is wrong, so nothing
// failed — a reader following the README simply believed the wrong thing.
//
// This test reads `package.json` and `README.md` and fails when the two
// disagree: a step added to the gate but not to the page, a step dropped from
// the page, or the same steps in a different order. A source test, for the
// same reason as `i18n-jsx-guard.test.ts`: the property is textual.
//
// When a step is added to `package.json`, add its line to the README chain and,
// if it is an `npm run` step, one entry to `NPM_MARKERS` — the test says which.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const CHAIN = "`npm run verify` =";

/**
 * What the README calls each `npm run` step. A `node scripts/...` step is
 * written the same in both files, so it needs no entry here.
 */
const NPM_MARKERS: Record<string, string> = {
  "npm run lint": "biome check --error-on-warnings .",
  "npm run token-lint": "token lint",
  "npm run dead-code": "dead-code lint",
  "npm run typecheck": "tsc --noEmit",
  "npm run test": 'node --test "src/**/*.test.ts" "scripts/**/*.test.mjs"',
  "npm run test:rust": "cargo test --manifest-path src-tauri/Cargo.toml",
  "npm run clippy": "cargo clippy --all-targets -- -D warnings",
  "npm run fmt:check": "cargo fmt --check",
  "npm run check:android": "scripts/check-android-target.mjs",
  "npm run build": "vite build",
};

/** The gate's steps, in the order `package.json` runs them. */
function verifyChain(): string[] {
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  const chain: unknown = pkg.scripts?.verify;
  assert.equal(typeof chain, "string", "package.json has no scripts.verify");
  assert.ok(typeof chain === "string");
  return chain.split(" && ").map((step) => step.trim());
}

/** The README's chain block: the text between the heading and its blank line. */
function readmeChain(): string {
  const readme = readFileSync(join(REPO, "README.md"), "utf8");
  const block = new RegExp(`${CHAIN}\\n([\\s\\S]*?)\\n\\n`).exec(readme)?.[1];
  assert.ok(block, `README.md has no "${CHAIN}" chain block`);
  return block;
}

/** How the README is expected to write a step, or undefined for an unknown one. */
function marker(step: string): string | undefined {
  return step.startsWith("node ") ? step : NPM_MARKERS[step];
}

test("the README chain names every step the gate runs", () => {
  const readme = readmeChain();
  const missing = verifyChain().filter((step) => {
    const expected = marker(step);
    return !expected || !readme.includes(expected);
  });
  assert.deepEqual(
    missing,
    [],
    "a step in package.json's verify chain is missing from README.md " +
      "(add it there, and to NPM_MARKERS here if it is an `npm run` step)",
  );
});

test("the README chain keeps the gate's order", () => {
  const readme = readmeChain();
  const steps = verifyChain();
  let previous = -1;
  for (const step of steps) {
    const at = readme.indexOf(marker(step) ?? step);
    assert.ok(
      at > previous,
      `${step} is out of order in README.md: it is listed before the step that runs before it`,
    );
    previous = at;
  }
});

test("the README chain has no step the gate does not run", () => {
  const steps = readmeChain().split("→").length;
  assert.equal(
    steps,
    verifyChain().length,
    "README.md lists a different number of steps than package.json runs",
  );
});

test("the README points a release at the audit that cannot skip", () => {
  const readme = readFileSync(join(REPO, "README.md"), "utf8");
  assert.ok(
    readme.includes("verify:release"),
    "README.md does not describe `npm run verify:release`",
  );
  assert.ok(
    readme.includes("check-advisories.mjs --require"),
    "README.md does not say that the release chain requires the audit",
  );
});

test("verify:release requires the audit and the Android gates", () => {
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  const release: unknown = pkg.scripts?.["verify:release"];
  assert.equal(typeof release, "string");
  assert.ok(
    typeof release === "string" &&
      release.includes("check-advisories.mjs --require"),
    "verify:release must require the advisory audit",
  );
  assert.ok(
    typeof release === "string" &&
      release.includes("scripts/verify-release.mjs"),
    "verify:release must run the release launcher that requires the Android gates",
  );
});
