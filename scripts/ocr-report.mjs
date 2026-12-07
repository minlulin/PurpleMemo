#!/usr/bin/env node
/**
 * OCR accuracy report — the measurement a batch must produce before it may
 * claim that reading pages works.
 *
 * Not part of `npm run verify`: it needs an engine and real samples, and a gate
 * that only passes on a machine with Tesseract installed would be a gate nobody
 * else could run. It is the tool the report is generated with, and it is
 * deliberately honest — with no engine it prints "unmeasured", never a number.
 *
 * Usage:
 *   node scripts/ocr-report.mjs [samples-dir] [langs]
 *
 * A sample is an image plus the page's real text in a file beside it with the
 * same stem and a `.txt` extension: `receipt-en.png` and `receipt-en.txt` in
 * the samples directory, the text typed by hand from the paper. With no
 * directory argument the script looks in the `docs` folder's `ocr-samples`.
 * A folder of samples is the owner's to provide — none ship in the repository,
 * because a receipt nobody typed the truth for measures nothing.
 *
 * Every image is read with the `tesseract` binary found on PATH, in the order
 * its stem sorts, and each sample gets the character and word accuracy
 * `src/lib/ocr.ts` computes. A missing engine is reported as a limitation of
 * this machine, which is exactly what it is.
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
const VERIFY_URL = "https://tesseract-ocr.github.io/tessdoc/Installation.html";

function engineVersion() {
  const probe = spawnSync("tesseract", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) return null;
  const first = (probe.stdout || probe.stderr || "").split("\n")[0].trim();
  return first.length > 0 ? first : "tesseract (version unreadable)";
}

function readSample(path, langs) {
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

const dir = resolve(process.argv[2] ?? "docs/ocr-samples");
const langs = process.argv[3];

const version = engineVersion();
if (version === null) {
  console.log(
    [
      "OCR accuracy report: UNMEASURED",
      "",
      "  no `tesseract` binary was found on PATH, so no page was read and no",
      "  accuracy number exists for this build. Do not quote one.",
      "",
      `  install an engine (${VERIFY_URL}), then run this again.`,
    ].join("\n"),
  );
  process.exit(0);
}

console.log(`OCR accuracy report — ${version}`);
if (langs !== undefined) console.log(`  languages: ${langs}`);
console.log("");

if (!existsSync(dir)) {
  console.log(`  no samples in ${dir} — nothing to measure.`);
  process.exit(0);
}

const samples = readdirSync(dir)
  .filter((name) => IMAGE.test(name))
  .sort();

if (samples.length === 0) {
  console.log(`  no images in ${dir} — nothing to measure.`);
  process.exit(0);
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
  const truth = normalizeOcrText(readFileSync(truthPath, "utf8"));
  const read = readSample(join(dir, name), langs);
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

console.log("");
console.log(accuracyTable(rows));
console.log("");
console.log(
  "  characters is 1 − edits ÷ the longer text; words is the same over words.",
);
console.log(
  "  A sample the engine did not run on is absent, not 0% — unmeasured and wrong are different findings.",
);
