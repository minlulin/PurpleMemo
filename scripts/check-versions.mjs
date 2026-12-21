#!/usr/bin/env node
/**
 * Version-consistency check: the release requires
 * `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml` to
 * agree, and the tag keeps the `v` while the manifests do not. A drift is
 * exactly the mistake that makes the updater silently ignore a release or
 * loop offering an update the user already has, so this runs in `verify`
 * (like `check-hooks.mjs`) and fails loudly.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// --- Tauri npm/crate parity ------------------------------------------------
// The 0.5.0 release proved a blind spot here: commit `c203ab8` bumped
// `@tauri-apps/api` to 2.13.0 and `@tauri-apps/plugin-updater` to 2.14.1 while
// the crates stayed at `tauri` 2.12.7 and `tauri-plugin-updater` 2.13.3. The
// gate was green on that tree, yet the Tauri CLI's precheck refuses every build
// while an npm Tauri package is a minor ahead of its crate, so the Android
// build aborted before compiling. The crates could not move forward instead
// (`tauri` 2.13.0 needs `gtk-sys` 0.19 while the dialog plugin's `rfd` pins
// 0.18), so the fix reverted the npm side. Nothing enforced the rule; this
// section does.
//
// The rule: major.minor must agree in either direction; patch may drift (the
// current tree ships `@tauri-apps/plugin-dialog` 2.8.4 against
// `tauri-plugin-dialog` 2.8.2). Crate versions come from the resolved
// `Cargo.lock`, which is what the build actually links — not from the
// requirement strings in `Cargo.toml`.
//
// Adding a plugin that has both an npm package and a crate is a deliberate
// edit to this list: the same way `check-capabilities.mjs` pins its files, and
// a rename must update it too.
export const TAURI_PARITY_PAIRS = [
  // `@tauri-apps/cli` is deliberately absent: it has no crate counterpart, and
  // 2.13.0 shipped fine in 0.5.0. `tauri-plugin-single-instance` is absent for
  // the mirror image (no npm side), and transitive crates (`tauri-build`,
  // `tauri-codegen`, …) are not pinned by any package here.
  { npm: "@tauri-apps/api", crate: "tauri" },
  { npm: "@tauri-apps/plugin-dialog", crate: "tauri-plugin-dialog" },
  {
    npm: "@tauri-apps/plugin-notification",
    crate: "tauri-plugin-notification",
  },
  { npm: "@tauri-apps/plugin-opener", crate: "tauri-plugin-opener" },
  { npm: "@tauri-apps/plugin-updater", crate: "tauri-plugin-updater" },
];

/**
 * `2.12.7` -> `{ major: 2, minor: 12, patch: 7 }`, parsed numerically: a string
 * compare would call `2.9` a later version than `2.12` and pass it. A
 * pre-release suffix (`2.0.0-rc.1`) keeps its numeric patch; anything without a
 * numeric major.minor.patch prefix is null, and the caller fails closed.
 */
export function parseVersion(value) {
  const [major, minor, patch] = String(value ?? "")
    .trim()
    .replace(/^v/, "")
    .split(".");
  if (!/^\d+$/.test(major ?? "")) return null;
  if (!/^\d+$/.test(minor ?? "")) return null;
  const patchNumber = /^(\d+)/.exec(patch ?? "")?.[1];
  if (patchNumber === undefined) return null;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patchNumber),
  };
}

/**
 * Every `[[package]]` entry's resolved version in a `Cargo.lock`, by crate
 * name. The lockfile, not `Cargo.toml`, is what the build links, so it is the
 * side the npm package must agree with.
 */
export function cargoLockVersions(text) {
  const versions = {};
  for (const block of String(text ?? "").split(/^\[\[package\]\]\s*$/m)) {
    const name = /^name\s*=\s*"([^"]+)"\s*$/m.exec(block)?.[1];
    const version = /^version\s*=\s*"([^"]+)"\s*$/m.exec(block)?.[1];
    if (name && version) versions[name] = version;
  }
  return versions;
}

/**
 * The parity verdict: one message per broken pair, and nothing when every pair
 * holds. Pure, and exported for `scripts/check-versions.test.mjs` — the
 * `c203ab8` tree no longer exists as a checkout, so the fail path is pinned
 * here instead. Fails closed: a missing npm package, a missing crate entry or
 * an unparseable version is a problem, never a pass.
 */
export function tauriParityProblems(pairs, npmVersions, crateVersions) {
  const problems = [];
  for (const pair of pairs) {
    const npm = npmVersions?.[pair.npm];
    const crate = crateVersions?.[pair.crate];
    if (npm === undefined) {
      problems.push(
        `${pair.npm} is in no package.json dependency list; a rename must update TAURI_PARITY_PAIRS in this check too`,
      );
      continue;
    }
    if (crate === undefined) {
      problems.push(
        `src-tauri/Cargo.lock has no ${pair.crate} entry; a rename must update TAURI_PARITY_PAIRS in this check too`,
      );
      continue;
    }
    const npmVersion = parseVersion(npm);
    const crateVersion = parseVersion(crate);
    if (npmVersion === null || crateVersion === null) {
      problems.push(
        `cannot parse ${pair.npm} ${npm} or ${pair.crate} ${crate}, so their major.minor parity cannot be established`,
      );
      continue;
    }
    if (
      npmVersion.major !== crateVersion.major ||
      npmVersion.minor !== crateVersion.minor
    ) {
      problems.push(
        `${pair.npm} ${npm} is major.minor ${npmVersion.major}.${npmVersion.minor}, but crate ${pair.crate} ${crate} is ${crateVersion.major}.${crateVersion.minor}`,
      );
    }
  }
  return problems;
}

// --- Release-runbook counts ---------------------------------------------------
// docs/RELEASE.md is what an operator reads while deciding whether a schema
// bump needs a backup-format bump or what a downgrade does. It drifted once:
// the runbook still described schema v26 / 53 regular / 44 backed-up tables
// while the code was at v28 / 55 / 46, and stated a payload rule the code
// had not followed since v19. The counts are therefore derived from the
// code (SCHEMA_VERSION, the CREATE TABLEs in BASELINE_SQL, BACKUP_TABLES)
// and the runbook must state the same numbers and the additive rule.
export function releaseDocProblems({ schemaText, backupText, releaseText }) {
  const problems = [];
  const schemaVersion = /pub const SCHEMA_VERSION: i64 = (\d+);/.exec(
    schemaText ?? "",
  )?.[1];
  const baseline = (schemaText ?? "").split("pub const BASELINE_SQL")[1] ?? "";
  const regularTables = (baseline.match(/CREATE TABLE /g) ?? []).length;
  const backupBlock =
    /export const BACKUP_TABLES = \[([\s\S]*?)\n\];/.exec(
      backupText ?? "",
    )?.[1] ?? "";
  const backupTables = (backupBlock.match(/^ {2}"/gm) ?? []).length;
  if (
    schemaVersion === undefined ||
    regularTables === 0 ||
    backupTables === 0
  ) {
    problems.push(
      "cannot derive schema version / table counts from schema.rs and backup.ts; a rename must update this check too",
    );
    return problems;
  }
  const doc = (releaseText ?? "").replace(/\s+/g, " ");
  const stated = new RegExp(
    `current schema is \\*\\*v${schemaVersion}\\*\\*: ${regularTables} regular tables`,
  );
  if (!stated.test(doc)) {
    problems.push(
      `docs/RELEASE.md does not state "current schema is **v${schemaVersion}**: ${regularTables} regular tables"`,
    );
  }
  const carried = new RegExp(
    `Of the ${regularTables}, ${backupTables} are carried in a backup`,
  );
  if (!carried.test(doc)) {
    problems.push(
      `docs/RELEASE.md does not state "Of the ${regularTables}, ${backupTables} are carried in a backup"`,
    );
  }
  if (!doc.includes("An additive backed-up table keeps the payload version")) {
    problems.push(
      "docs/RELEASE.md does not state the additive-table payload rule the code follows",
    );
  }
  return problems;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    console.error(
      `check-versions: FAILED — cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`,
    );
    process.exit(1);
  }
}

function readCargoVersion(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    console.error(
      `check-versions: FAILED — cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`,
    );
    process.exit(1);
  }
  const match = /^version\s*=\s*"([^"]+)"\s*$/m.exec(text);
  if (!match?.[1]) {
    console.error(
      `check-versions: FAILED — no [package] version found in ${path}`,
    );
    process.exit(1);
  }
  return match[1];
}

// --- Limits that exist in both languages -----------
// These values are enforced on ONE side and documented on the other: the Rust
// command refuses an oversized photo, the TypeScript exporter refuses to write
// an archive that restore would reject. They carried different names in the two
// languages and were kept in sync by nothing but care, so a rename or a value
// change in one place now fails the gate with the pair named.
const SHARED_LIMITS = [
  {
    what: "per-photo ceiling (25 MiB)",
    ts: { file: "src/lib/backup.ts", name: "MAX_BACKUP_PHOTO_BYTES" },
    // The ceiling moved with the photo commands into `commands/photos.rs`
    // (P2/Session 3); a scan of `commands.rs` alone would find nothing and
    // this check would report the constant as missing.
    rust: {
      file: "src-tauri/src/commands/photos.rs",
      name: "MAX_SAVED_PHOTO_BYTES",
    },
  },
];

/** `25 * 1024 * 1024` -> a number, or null. */
function numericConstant(text, name) {
  const line = new RegExp(
    `(?:export )?(?:const|static) ${name}\\s*(?::[^=]+)?=\\s*([0-9_ *]+);`,
  ).exec(text);
  const expr = line?.[1];
  if (!expr) return null;
  const cleaned = expr.replace(/_/g, "");
  if (!/^[0-9 *]+$/.test(cleaned)) return null;
  return cleaned
    .split("*")
    .map((part) => Number(part.trim()))
    .reduce((a, b) => a * b, 1);
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    console.error(
      `check-versions: FAILED — cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`,
    );
    process.exit(1);
  }
}

function main() {
  const pkg = readJson("package.json").version;
  const tauri = readJson("src-tauri/tauri.conf.json").version;
  const cargo = readCargoVersion("src-tauri/Cargo.toml");

  for (const [name, value] of Object.entries({ pkg, tauri, cargo })) {
    if (typeof value !== "string" || value.length === 0) {
      console.error(`check-versions: FAILED — ${name} version is missing`);
      process.exit(1);
    }
  }

  if (pkg !== tauri || pkg !== cargo) {
    console.error(
      "check-versions: FAILED — versions disagree:\n" +
        `  package.json: ${pkg}\n` +
        `  src-tauri/tauri.conf.json: ${tauri}\n` +
        `  src-tauri/Cargo.toml: ${cargo}\n` +
        "  Bump all three together (docs/RELEASE.md step 3).",
    );
    process.exit(1);
  }

  for (const limit of SHARED_LIMITS) {
    const tsValue = numericConstant(
      readFileSync(limit.ts.file, "utf8"),
      limit.ts.name,
    );
    const rustValue = numericConstant(
      readFileSync(limit.rust.file, "utf8"),
      limit.rust.name,
    );
    if (tsValue === null || rustValue === null) {
      console.error(
        `check-versions: FAILED — ${limit.what}: cannot read ${limit.ts.name} (${limit.ts.file}) ` +
          `or ${limit.rust.name} (${limit.rust.file}); a rename must update this check too.`,
      );
      process.exit(1);
    }
    if (tsValue !== rustValue) {
      console.error(
        `check-versions: FAILED — ${limit.what} disagrees across the boundary:\n` +
          `  ${limit.ts.file} ${limit.ts.name} = ${tsValue}\n` +
          `  ${limit.rust.file} ${limit.rust.name} = ${rustValue}`,
      );
      process.exit(1);
    }
  }

  // --- Tauri npm/crate parity ------------------------------------------------
  const manifest = readJson("package.json");
  const parityProblems = tauriParityProblems(
    TAURI_PARITY_PAIRS,
    { ...manifest.dependencies, ...manifest.devDependencies },
    cargoLockVersions(readText("src-tauri/Cargo.lock")),
  );
  if (parityProblems.length > 0) {
    console.error(
      "check-versions: FAILED — Tauri npm/crate parity is broken:\n" +
        parityProblems.map((problem) => `  ${problem}`).join("\n") +
        "\n  The CLI's precheck refuses every build while an npm Tauri package" +
        " and its Rust crate disagree on major.minor: move the two sides" +
        " together or not at all — docs/RELEASE.md step 1.",
    );
    process.exit(1);
  }

  // --- Pinned toolchains ---------------------------------------------------------
  // `.nvmrc` and `rust-toolchain.toml` are what a fresh clone actually installs;
  // `engines.node` and `rust-version` are what npm, the gate and clippy believe.
  // They drifted apart once (F10), and a stale `rust-version` quietly changes
  // which clippy lints run, so the pairs are asserted rather than remembered.

  const nvmNode = readText(".nvmrc").trim().split(/\r?\n/)[0].trim();
  const enginesNode = readJson("package.json").engines?.node ?? "";
  if (!nvmNode) {
    console.error("check-versions: FAILED — .nvmrc names no Node version");
    process.exit(1);
  }
  if (enginesNode !== `>=${nvmNode}`) {
    console.error(
      "check-versions: FAILED — the pinned Node versions disagree:\n" +
        `  .nvmrc: ${nvmNode}\n` +
        `  package.json engines.node: ${enginesNode || "(missing)"}\n` +
        `  Set engines.node to ">=${nvmNode}" so npm enforces the version` +
        " the gate runs on (README, Development).",
    );
    process.exit(1);
  }

  const toolchainChannel = /^\s*channel\s*=\s*"([^"]+)"\s*$/m.exec(
    readText("rust-toolchain.toml"),
  )?.[1];
  const cargoRustVersion = /^rust-version\s*=\s*"([^"]+)"\s*$/m.exec(
    readText("src-tauri/Cargo.toml"),
  )?.[1];
  if (!toolchainChannel || !cargoRustVersion) {
    console.error(
      "check-versions: FAILED — cannot read the pinned Rust version:\n" +
        `  rust-toolchain.toml [toolchain] channel: ${toolchainChannel ?? "(missing)"}\n` +
        `  src-tauri/Cargo.toml rust-version: ${cargoRustVersion ?? "(missing)"}\n` +
        "  A rename must update this check too.",
    );
    process.exit(1);
  }
  if (toolchainChannel !== cargoRustVersion) {
    console.error(
      "check-versions: FAILED — the pinned Rust versions disagree:\n" +
        `  rust-toolchain.toml: ${toolchainChannel}\n` +
        `  src-tauri/Cargo.toml rust-version: ${cargoRustVersion}\n` +
        "  Bump both together: clippy checks against rust-version while the" +
        " gate builds with the toolchain.",
    );
    process.exit(1);
  }

  // The notes promise the user which schema their database becomes, and the
  // migration is forward-only, so a stale number there is a wrong upgrade
  // promise: the notes said "schema v12" while `SCHEMA_VERSION` was 14.
  const schemaVersion = /pub const SCHEMA_VERSION: i64 = (\d+);/.exec(
    readText("src-tauri/src/schema.rs"),
  )?.[1];
  // Only the top section (the release being cut) is pinned to SCHEMA_VERSION;
  // older sections name the schema they shipped with and are history.
  const notes = readText("RELEASE_NOTES.md");
  const firstSectionEnd = notes.indexOf("\n## ");
  const topSection =
    firstSectionEnd === -1 ? notes : notes.slice(0, firstSectionEnd);
  const namedSchema = [...topSection.matchAll(/schema v(\d+)/gi)].map(
    (match) => match[1],
  );
  if (
    schemaVersion === undefined ||
    namedSchema.length === 0 ||
    namedSchema.some((named) => named !== schemaVersion)
  ) {
    const named = [...new Set(namedSchema)]
      .map((v) => `schema v${v}`)
      .join(", ");
    console.error(
      "check-versions: FAILED — the release notes and the schema disagree:\n" +
        `  src-tauri/src/schema.rs: SCHEMA_VERSION = ${schemaVersion ?? "(unreadable)"}\n` +
        `  RELEASE_NOTES.md: ${named || "names no schema version"}\n` +
        "  The notes must name the schema the code actually applies.",
    );
    process.exit(1);
  }

  // The notes' heading is the version the release publishes under, and it
  // went stale once: the notes still described work "after 0.5.0" while
  // the manifests were 0.7.0 (Arena review F2, 2026-12-12). Only the
  // heading is checked — the body legitimately names older versions
  // (upgrade paths, fixture history), so a blanket version scan would
  // false-fail.
  const notesHeading = readText("RELEASE_NOTES.md").split("\n", 1)[0] ?? "";
  if (!notesHeading.includes(pkg)) {
    console.error(
      "check-versions: FAILED — the release notes heading and the manifests disagree:\n" +
        `  package.json: ${pkg}\n` +
        `  RELEASE_NOTES.md heading: ${notesHeading || "(empty)"}\n` +
        "  The heading must name the version being released.",
    );
    process.exit(1);
  }

  const docProblems = releaseDocProblems({
    schemaText: readText("src-tauri/src/schema.rs"),
    backupText: readText("src/lib/backup.ts"),
    releaseText: readText("docs/RELEASE.md"),
  });
  if (docProblems.length > 0) {
    console.error(
      "check-versions: FAILED — docs/RELEASE.md and the code disagree:\n" +
        docProblems.map((problem) => `  ${problem}`).join("\n") +
        "\n  Update the runbook counts/rule to match schema.rs and backup.ts.",
    );
    process.exit(1);
  }

  // No jsdom and no rendered-component tests before 1.0: a `*.test.tsx` in
  // the tree would be invisible to `node --test` and silently unrun.
  const componentTests = [];
  const scanTests = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) scanTests(path);
      else if (entry.name.endsWith(".test.tsx")) componentTests.push(path);
    }
  };
  scanTests("src");
  if (componentTests.length > 0) {
    console.error(
      "check-versions: FAILED — rendered-component test(s) exist but no runner runs them: " +
        componentTests.join(", "),
    );
    process.exit(1);
  }

  console.log(
    `check-versions: OK — all three manifests agree on ${pkg}; ` +
      `Node ${nvmNode} and Rust ${toolchainChannel} are pinned on both sides; ` +
      `Tauri npm/crate parity holds for ${TAURI_PARITY_PAIRS.length} pairs; ` +
      `RELEASE_NOTES.md names ${pkg} and schema v${schemaVersion}`,
  );
}

// Importable by scripts/check-versions.test.mjs, which proves the parity
// verdict without a checkout of the broken tree; running the file still runs
// the gate.
if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
