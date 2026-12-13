#!/usr/bin/env node
/**
 * Dependency-advisory gate (review #28).
 *
 * Purple Memo ships an auto-updater: a vulnerable or compromised dependency is
 * not a local inconvenience, it is a supply-chain event that reaches every
 * install on the next check. Nothing else in `npm run verify` looks at
 * advisories — the lockfiles are pinned and reviewed, but a CVE published
 * against a pinned version changes the world without changing a file.
 *
 * Two audits, one policy (Tier 2, item 4 of the review):
 *
 *   - npm: `--omit=dev --audit-level=high` — a high or critical advisory in a
 *     shipped dependency fails the gate; moderate and below are printed, not
 *     fatal, which is the written threshold the review asked for;
 *   - cargo: `cargo audit` over `src-tauri` — any advisory it reports fails.
 *
 * Both tools can be absent. `cargo-audit` is not part of a Rust toolchain, and
 * `npm audit` needs a registry to answer. A missing tool skips its half WITH A
 * PRINTED LINE — never silently, and never a red gate on a fresh clone, which
 * is the same rule `check-android-apk.mjs` follows for a missing APK.
 *
 * Findings this project has decided to live with are listed in `ACCEPTED`,
 * each with the reason and the condition that ends the acceptance. They are
 * passed to `cargo audit --ignore` and printed on every run, so an accepted
 * advisory is visible in the gate's own output rather than hidden in a config
 * file. An entry without a reason fails the step: an unstated exception is a
 * silenced finding.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const RUST_DIR = join(REPO, "src-tauri");

/** `npm audit` thresholds: fail at `high`, print the rest. */
const NPM_AUDIT = "npm audit --omit=dev --audit-level=high";
const CARGO_AUDIT = "cargo audit";

/**
 * Advisories accepted for a stated reason. `crate` and `ids` are what
 * `cargo audit` would otherwise fail on; `reason` says why the risk does not
 * reach this app, and `until` says when the entry gets another look.
 */
const ACCEPTED = [
  {
    crate: "zip 4.6.1",
    ids: [
      "RUSTSEC-2026-0367",
      "RUSTSEC-2026-0368",
      "RUSTSEC-2026-0369",
      "RUSTSEC-2026-0429",
      "RUSTSEC-2026-0545",
      "RUSTSEC-2026-0548",
    ],
    reason:
      "the version `tauri-plugin-updater` 2.13.3 pins; the fixed 9.x ships " +
      "with updater 3, which is still an alpha. The app never calls zip " +
      "itself — the updater only extracts an archive it fetched over TLS from " +
      "the update endpoint, and a tampered archive is caught by the signature " +
      "check before extraction.",
    until: "tauri-plugin-updater 3.0 is stable",
  },
  {
    crate: "glib 0.18.5",
    ids: ["RUSTSEC-2024-0429"],
    reason:
      "a Linux-only path pulled in by Tauri's GTK stack, so it never reaches " +
      "the Windows or Android builds. The flaw is in an iterator over " +
      "`glib::VariantStrIter`, which this app does not use.",
    until: "the next Tauri release moves glib to 0.20",
  },
];

let failed = false;

function run(commandLine, cwd) {
  // Fixed command lines only — no user input reaches the shell. `shell: true`
  // is what lets `npm` resolve on Windows, where it is `npm.cmd`.
  return spawnSync(commandLine, {
    cwd,
    shell: true,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function skip(what, why) {
  console.log(`check-advisories: skipped ${what} — ${why}`);
}

/** Every accepted advisory id, as `cargo audit --ignore` arguments. */
function ignoreArguments(accepted = ACCEPTED) {
  return accepted.flatMap((entry) => entry.ids.map((id) => `--ignore ${id}`));
}

/** Say out loud what the gate is accepting, and why. */
function printAccepted(accepted = ACCEPTED) {
  for (const entry of accepted) {
    if (!entry.reason || entry.reason.trim() === "") {
      throw new Error(`the ${entry.crate} exception has no written reason`);
    }
    if (!entry.until || entry.until.trim() === "") {
      throw new Error(`the ${entry.crate} exception has no end condition`);
    }
    console.log(
      `check-advisories: accepted ${entry.ids.length} advisory(ies) for ${entry.crate} — ` +
        `${entry.reason} Revisit when ${entry.until}.`,
    );
  }
}

/** Trimmed output of a run, for the message; empty when there was none. */
function output(result) {
  return `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
}

/** Announce the result once, and record a failure rather than exiting early. */
function report(what, result) {
  const text = output(result);
  if (text !== "") console.log(text);
  if (result.status === 0) {
    console.log(`check-advisories: ${what} OK`);
    return;
  }
  failed = true;
  console.error(
    `check-advisories: FAILED — ${what} reported an advisory (see above). ` +
      "High and critical findings block the gate; update the pinned version or record why the advisory does not apply.",
  );
}

// 1. npm — always present with this project, but a broken `npm` still skips
//    with a line instead of crashing the gate.
const npmProbe = run("npm --version", REPO);
if (npmProbe.status !== 0) {
  skip("the npm audit", "`npm` did not answer");
} else {
  report("npm audit", run(NPM_AUDIT, REPO));
}

// 2. cargo — `cargo audit` is a separate install. A missing one is a skip with
//    the install command in the line, so the next person knows what to run.
const cargoPresent = run("cargo --version", REPO).status === 0;
const auditPresent =
  cargoPresent && run("cargo audit --version", REPO).status === 0;
if (!cargoPresent) {
  skip(
    "the cargo audit",
    "no `cargo` on PATH, so the Rust crates were not checked",
  );
} else if (!auditPresent) {
  skip(
    "the cargo audit",
    "`cargo-audit` is not installed — run `cargo install cargo-audit` to check the Rust crates",
  );
} else {
  printAccepted();
  report(
    "cargo audit",
    run([CARGO_AUDIT, ...ignoreArguments()].join(" "), RUST_DIR),
  );
}

if (failed) process.exit(1);
