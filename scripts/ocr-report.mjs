#!/usr/bin/env node
/**
 * OCR accuracy report — the measurement a batch must produce before it may
 * claim that reading pages works.
 *
 * Not part of `npm run verify`: it needs a reader and real samples, and a gate
 * that only passes on a machine with a reader would be a gate nobody else
 * could run. It is the tool the report is generated with, and it is
 * deliberately honest — with no reader it prints "unmeasured", never a number.
 *
 * Usage:
 *   node scripts/ocr-report.mjs [samples-dir] [langs]
 *
 * Two engines are supported, in this order:
 *
 *   1. **Windows built-in reader** (`Windows.Media.Ocr`), run through the Rust
 *      helper `src-tauri/examples/ocr_measure.rs` — the same reader the app
 *      calls through `src-tauri/src/ocr.rs`. This is the default on Windows.
 *   2. **Tesseract** from `tesseract` on PATH, for any OS. The optional
 *      `[langs]` argument is passed to it as `-l`.
 *
 * Setting `PM_OCR_ENGINE=tesseract` forces the Tesseract path when both exist.
 * The per-page accuracy numbers are computed here with `src/lib/ocr.ts`, so
 * both engines are scored the same way.
 *
 * A sample is an image plus the page's real text in a file beside it with the
 * same stem and a `.txt` extension: `receipt-en.png` and `receipt-en.txt` in
 * the samples directory, the text typed by hand from the paper. With no
 * directory argument the script looks in `docs/ocr-samples`. The rendered
 * samples made by `scripts/make-ocr-samples.ps1` live there and say in
 * `docs/OCR_MEASUREMENT.md` that they are rendered, not photographed.
 *
 * A missing reader is reported as a limitation of this machine, which is
 * exactly what it is.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  accuracyRow,
  accuracyTable,
  normalizeOcrText,
  percent,
} from "../src/lib/ocr.ts";

const IMAGE = /\.(png|jpe?g|webp|tiff?)$/i;
const TESSERACT_HELP =
  "https://tesseract-ocr.github.io/tessdoc/Installation.html";

function tesseractVersion() {
  const probe = spawnSync("tesseract", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) return null;
  const first = (probe.stdout || probe.stderr || "").split("\n")[0].trim();
  return first.length > 0 ? first : "tesseract (version unreadable)";
}

function tesseractRead(path, langs) {
  const args = [path, "stdout"];
  if (langs !== undefined) args.push("-l", langs);
  const run = spawnSync("tesseract", args, { encoding: "utf8" });
  if (run.error || run.status !== 0) {
    return {
      error: (run.stderr || run.error?.message || "unknown failure").trim(),
    };
  }
  return { text: normalizeOcrText(run.stdout) };
}

function unmeasured(reason, hint) {
  console.log(
    [
      "OCR accuracy report: UNMEASURED",
      "",
      `  ${reason}`,
      "  Nothing was measured, so no accuracy number exists for this build.",
      "  Do not quote one.",
      "",
      `  ${hint}`,
    ].join("\n"),
  );
  process.exit(0);
}

const dir = resolve(process.argv[2] ?? "docs/ocr-samples");
const langs = process.argv[3];
const forceTesseract = process.env.PM_OCR_ENGINE === "tesseract";

const samples = existsSync(dir)
  ? readdirSync(dir)
      .filter((name) => IMAGE.test(name))
      .sort()
  : [];

if (samples.length === 0) {
  unmeasured(
    `no samples in ${dir} — nothing to measure.`,
    "add image + .txt pairs, or run scripts/make-ocr-samples.ps1 for the rendered set.",
  );
}

/** The shared footer: the table and the two definitions, for every engine. */
function printSummary(rows) {
  console.log("");
  console.log(accuracyTable(rows));
  console.log("");
  console.log(
    "  characters is 1 − edits ÷ the longer text; words is the same over words.",
  );
  console.log(
    "  A sample the engine did not run on is absent, not 0% — unmeasured and wrong are different findings.",
  );
}

const tesseract =
  forceTesseract || process.platform !== "win32" ? tesseractVersion() : null;

if (tesseract !== null) {
  console.log(`OCR accuracy report — ${tesseract}`);
  if (langs !== undefined) console.log(`  languages: ${langs}`);
  console.log("");
  const rows = [];
  for (const name of samples) {
    const stem = name.replace(IMAGE, "");
    const truthPath = join(dir, `${stem}.txt`);
    if (!existsSync(truthPath)) {
      console.log(
        `  ${name}: skipped — no ${stem}.txt beside it to compare with.`,
      );
      continue;
    }
    const truth = normalizeOcrText(readFileSync(truthPath, "utf8"));
    const read = tesseractRead(join(dir, name), langs);
    if (read.error !== undefined) {
      console.log(`  ${name}: engine failed — ${read.error}`);
      continue;
    }
    const row = accuracyRow({ name, truth, hypothesis: read.text });
    rows.push(row);
    console.log(
      `  ${name}: characters ${percent(row.characters)}, words ${percent(row.words)}`,
    );
  }
  printSummary(rows);
  process.exit(0);
}

if (process.platform !== "win32") {
  unmeasured(
    "no reader was found: no `tesseract` on PATH and the Windows reader exists only on Windows.",
    `install an engine (${TESSERACT_HELP}), then run this again.`,
  );
}

const manifest = resolve("src-tauri/Cargo.toml");
const helper = resolve("src-tauri/examples/ocr_measure.rs");
if (!existsSync(helper)) {
  unmeasured(
    "the Windows reader helper src-tauri/examples/ocr_measure.rs is missing.",
    "restore the helper, or install Tesseract.",
  );
}

// One cargo run for the whole directory: the helper prints one JSON line per
// sample and the first line names the reader and its languages.
const run = spawnSync(
  "cargo",
  [
    "run",
    "--quiet",
    "--manifest-path",
    manifest,
    "--example",
    "ocr_measure",
    "--",
    dir,
  ],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);
if (run.error || run.status !== 0) {
  const detail = (run.stderr || run.error?.message || "unknown failure").trim();
  unmeasured(
    `the Windows reader could not be started: ${detail}`,
    `install Tesseract (${TESSERACT_HELP}) or fix the Rust build.`,
  );
}

const lines = (run.stdout || "")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line.length > 0);
const header = lines.find((line) => line.includes('"status"'));
if (header === undefined) {
  unmeasured(
    "the Windows reader helper returned no status line.",
    "check `cargo run --quiet --manifest-path src-tauri/Cargo.toml --example ocr_measure -- docs/ocr-samples`.",
  );
}
const status = JSON.parse(header).status;
if (status.engine === "none" || status.langs.length === 0) {
  unmeasured(
    "no Windows text-recognition language is installed on this machine.",
    "Windows Settings → Time & language → Language → Add a language with speech/text recognition.",
  );
}

console.log(`OCR accuracy report — Windows built-in reader (${status.engine})`);
console.log(`  recognizer languages: ${status.langs.join(", ")}`);
if (langs !== undefined) {
  console.log(`  (the [langs] argument is Tesseract-only; ignored here)`);
}
console.log("");

const results = new Map();
for (const line of lines) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    continue;
  }
  if (typeof entry.name === "string") results.set(entry.name, entry);
}

const rows = [];
for (const name of samples) {
  const stem = name.replace(IMAGE, "");
  const truthPath = join(dir, `${stem}.txt`);
  if (!existsSync(truthPath)) {
    console.log(
      `  ${name}: skipped — no ${stem}.txt beside it to compare with.`,
    );
    continue;
  }
  const entry = results.get(name);
  if (entry === undefined) {
    console.log(`  ${name}: the reader returned no answer.`);
    continue;
  }
  if (entry.ok !== true) {
    console.log(`  ${name}: engine failed — ${entry.error}`);
    continue;
  }
  const truth = normalizeOcrText(readFileSync(truthPath, "utf8"));
  const row = accuracyRow({
    name,
    truth,
    hypothesis: normalizeOcrText(entry.text),
  });
  rows.push(row);
  console.log(
    `  ${name}: characters ${percent(row.characters)}, words ${percent(row.words)}`,
  );
}

printSummary(rows);
