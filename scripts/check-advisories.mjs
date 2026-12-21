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
 * with the reason and the condition that ends the acceptance, and printed on
 * every run, so an accepted advisory is visible in the gate's output rather
 * than hidden in a config file. An entry without a written reason fails the
 * gate: an unstated exception is a silenced finding.
 *
 * An acceptance expires in two ways, and both fail the gate naming the entry:
 *
 *   - the crate version in the entry no longer matches `Cargo.lock`, so the
 *     thing that was reviewed is no longer what builds; or
 *   - `cargo audit` no longer reports one of the entry's ids, so the toxic
 *     finding is gone and the exception is now just a hole.
 *
 * `cargo audit` therefore runs WITHOUT `--ignore`: the gate reads what it
 * reports and decides which findings are accepted, which is what makes a
 * stale entry detectable at all.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const RUST_DIR = join(REPO, "src-tauri");

/** `npm audit` thresholds: fail at `high`, print the rest. */
const NPM_AUDIT = "npm audit --omit=dev --audit-level=high";
const CARGO_AUDIT = "cargo audit";

/**
 * Advisories accepted for a stated reason. `crate` and `version` name what the
 * decision was made against — the version `Cargo.lock` must still hold; `ids`
 * are the findings it covers; `reason` says why the risk does not reach this
 * app and when the entry gets another look.
 */
const ACCEPTED = [
  {
    crate: "zip",
    version: "4.6.1",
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
      "check before extraction. Revisit when tauri-plugin-updater 3.0 is stable.",
    expires: "2027-06-30",
  },
  {
    crate: "glib",
    version: "0.18.5",
    ids: ["RUSTSEC-2024-0429"],
    reason:
      "a Linux-only path pulled in by Tauri's GTK stack, so it never reaches " +
      "the Windows or Android builds. The flaw is in an iterator over " +
      "`glib::VariantStrIter`, which this app does not use. Revisit when the " +
      "next Tauri release moves glib to 0.20.",
    expires: "2027-06-30",
  },
];

/** Return shape errors before an accepted advisory can silence a finding. */
export function acceptedEntryProblems(entry) {
  if (entry === null || typeof entry !== "object") {
    return ["is not an object"];
  }
  const problems = [];
  if (typeof entry.crate !== "string" || entry.crate.trim() === "") {
    problems.push("has no crate name");
  }
  if (typeof entry.version !== "string" || entry.version.trim() === "") {
    problems.push("has no reviewed version");
  }
  if (
    !Array.isArray(entry.ids) ||
    entry.ids.length === 0 ||
    entry.ids.some((id) => typeof id !== "string" || id.trim() === "")
  ) {
    problems.push("has no non-empty advisory id list");
  }
  if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
    problems.push("has no written reason");
  }
  if (
    typeof entry.expires !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(entry.expires) ||
    Number.isNaN(Date.parse(entry.expires))
  ) {
    problems.push("has no valid expires date (YYYY-MM-DD)");
  }
  return problems;
}

/** An accepted advisory past its expiry is a finding again. */
export function isExpired(entry, today = new Date()) {
  if (typeof entry?.expires !== "string") return true;
  return entry.expires < today.toISOString().slice(0, 10);
}

/**
 * The release path: `--require` (or `PM_REQUIRE_AUDIT=1`) turns a missing tool
 * into a failure, so a machine without `cargo-audit` cannot hand over a green
 * gate. The push path keeps the skip, so a fresh clone can still run `verify`.
 */
const REQUIRED =
  process.argv.includes("--require") || process.env.PM_REQUIRE_AUDIT === "1";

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
  if (!REQUIRED) {
    console.log(`check-advisories: skipped ${what} — ${why}`);
    return;
  }
  failed = true;
  console.error(
    `check-advisories: FAILED — ${what} did not run, and this run requires it ` +
      `(--require or PM_REQUIRE_AUDIT=1): ${why}`,
  );
}

/** Every locked version of every crate, so a duplicate name is not a miss. */
function lockedVersions() {
  const lock = readFileSync(join(RUST_DIR, "Cargo.lock"), "utf8");
  const versions = new Map();
  for (const block of lock.split("[[package]]")) {
    const name = /^name = "(.+)"$/m.exec(block)?.[1];
    const version = /^version = "(.+)"$/m.exec(block)?.[1];
    if (!name || !version) continue;
    versions.set(name, [...(versions.get(name) ?? []), version]);
  }
  return versions;
}

/**
 * The `{ id, crate, warning }` of each advisory in `cargo audit` output. The
 * plain-text report is one `Crate:`/`Version:`/`ID:` block per finding,
 * blank-line separated. A block carrying `Warning:` is an unmaintained, unsound
 * or yanked crate: printed, never blocking, the policy this gate started with.
 * Blocks without an `ID:` are yanked-crate warnings and carry no advisory.
 */
function reportedFindings(text) {
  return text.split(/\r?\n\s*\r?\n/).flatMap((block) => {
    const id = /^ID:\s*(\S+)/m.exec(block)?.[1];
    const crate = /^Crate:\s*(\S+)/m.exec(block)?.[1];
    if (!id || !crate) return [];
    return [{ id, crate, warning: /^Warning:/m.test(block) }];
  });
}

/** Decide whether Cargo produced enough evidence to inspect its findings. */
export function cargoAuditVerdict(text, status) {
  if (!/Scanning Cargo\.lock/.test(text)) {
    return {
      complete: false,
      reason:
        "Check that crates.io and the advisory database are reachable, then run the gate again",
      reported: [],
    };
  }
  const reported = reportedFindings(text);
  // A normal cargo-audit finding exits nonzero, so its status alone cannot
  // block accepted findings. A nonzero exit with no parsed finding is the
  // fail-open crash case: the scan banner appeared, but no verdict exists.
  if (status !== 0 && reported.length === 0) {
    return {
      complete: false,
      reason:
        "cargo audit exited nonzero without reporting a finding; inspect its output and run the gate again",
      reported,
    };
  }
  return { complete: true, reason: "", reported };
}

/** A finding the gate will not pass, named so the reader knows what to edit. */
function failEntry(reason) {
  failed = true;
  console.error(`check-advisories: FAILED — ${reason}`);
}

/** Trimmed output of a run, for the message; empty when there was none. */
function output(result) {
  return `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
}

/**
 * The audit never answered — an unreachable registry, a failed advisory-DB
 * fetch, a broken tool. That is a different repair from a finding, and it must
 * not read as one: a network error would otherwise say "an advisory was
 * found", and someone would go looking for a crate to bump.
 */
function incomplete(what, hint) {
  failed = true;
  console.error(
    `check-advisories: FAILED — ${what} did not complete, so it found nothing ` +
      `either way (see its output above). ${hint}.`,
  );
}

/** The audit ran and said no: name the finding, never the network. */
function failFinding(what, reason) {
  failed = true;
  console.error(`check-advisories: FAILED — ${what} found ${reason}.`);
}

function main() {
  // 1. npm — always present with this project, but a broken `npm` still skips
  //    with a line instead of crashing the gate.
  const npmProbe = run("npm --version", REPO);
  if (npmProbe.status !== 0) {
    skip("the npm audit", "`npm` did not answer");
  } else {
    const result = run(NPM_AUDIT, REPO);
    const text = output(result);
    if (text !== "") console.log(text);
    // Every finished `npm audit` ends with its count, even when the count is
    // zero or the answer is fatal. No count means it never reached the registry.
    if (!/found \d+ vulnerabilit/.test(text)) {
      incomplete(
        "npm audit",
        "Check that the registry is reachable, then run the gate again",
      );
    } else if (result.status !== 0) {
      failFinding(
        "npm audit",
        "a high or critical advisory (listed above); update the pinned version or " +
          "record why the advisory does not apply",
      );
    } else {
      console.log("check-advisories: npm audit OK");
    }
    // Dev dependencies are audited too: a compromised build tool runs on the
    // release machine with the signing key in reach.
    const devResult = run("npm audit --audit-level=high", REPO);
    const devText = output(devResult);
    if (devText !== "") console.log(devText);
    if (!/found \d+ vulnerabilit/.test(devText)) {
      incomplete(
        "npm audit (dev dependencies)",
        "Check that the registry is reachable, then run the gate again",
      );
    } else if (devResult.status !== 0) {
      failFinding(
        "npm audit (dev dependencies)",
        "a high or critical advisory (listed above); update the pinned version or " +
          "record why the advisory does not apply",
      );
    }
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
    const result = run(CARGO_AUDIT, RUST_DIR);
    const text = output(result);
    if (text !== "") console.log(text);
    const verdict = cargoAuditVerdict(text, result.status);
    if (!verdict.complete) {
      incomplete("cargo audit", verdict.reason);
    } else {
      const reported = verdict.reported;
      const accepted = new Set();
      const locked = lockedVersions();
      for (const entry of ACCEPTED) {
        const shapeProblems = acceptedEntryProblems(entry);
        if (shapeProblems.length > 0) {
          failEntry(
            `the ${entry.crate ?? "unknown"} ACCEPTED entry ${shapeProblems.join(", ")}`,
          );
          continue;
        }
        if (isExpired(entry)) {
          failEntry(
            `the ${entry.crate} ACCEPTED entry expired on ${entry.expires}: re-check the advisory and renew or remove the entry in ${fileURLToPath(import.meta.url)}`,
          );
          continue;
        }
        const versions = locked.get(entry.crate) ?? [];
        if (!versions.includes(entry.version)) {
          failEntry(
            `the ${entry.crate} entry was reviewed against ${entry.version}, but ` +
              `Cargo.lock has ${versions.join(", ") || "no such crate"}: re-check its ` +
              `advisories, then update or remove the entry in ${fileURLToPath(import.meta.url)}`,
          );
          continue;
        }
        const missing = entry.ids.filter(
          (id) => !reported.some((finding) => finding.id === id),
        );
        if (missing.length > 0) {
          failEntry(
            `the ${entry.crate} entry lists ${missing.join(", ")}, which cargo audit ` +
              `no longer reports: the finding is gone, so remove ` +
              `${missing.length === 1 ? "it" : "those ids"} from ACCEPTED`,
          );
          continue;
        }
        for (const id of entry.ids) accepted.add(id);
        console.log(
          `check-advisories: accepted ${entry.crate} ${entry.version} — ${entry.reason}`,
        );
      }
      const blocked = reported.filter(
        (finding) => !finding.warning && !accepted.has(finding.id),
      );
      if (blocked.length > 0) {
        failEntry(
          `${blocked.length} reported advisory(ies) are not accepted: ` +
            `${blocked.map((finding) => `${finding.id} (${finding.crate})`).join(", ")}. ` +
            "Update the pinned version or add a written entry to ACCEPTED.",
        );
      } else if (!failed) {
        console.log("check-advisories: cargo audit OK");
      }
    }
  }

  if (failed) process.exit(1);
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
