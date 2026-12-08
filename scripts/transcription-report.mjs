#!/usr/bin/env node
/**
 * Speech-to-words accuracy report — the measurement Batch 7 must produce before
 * it may claim that a recording becomes readable words.
 *
 * Not part of `npm run verify`: it needs an engine, a model and real recordings,
 * and a gate that only passed on a machine carrying a 1 GB model would be a gate
 * nobody else could run. It is the tool the report is generated with, and it is
 * deliberately honest — with no engine it prints "UNMEASURED", never a number.
 *
 * Usage:
 *   node scripts/transcription-report.mjs [samples-dir] [engine-command]
 *
 * A sample is a recording plus what was actually said, typed by hand, in a file
 * beside it with the same stem and a `.txt` extension: `clinic-my.m4a` and
 * `clinic-my.txt`. With no directory argument the script looks in the `docs`
 * folder's `speech-samples`. A folder of samples is the owner's to provide —
 * none ship in the repository, because a recording nobody typed the truth for
 * measures nothing.
 *
 * The engine is whatever command this machine has (`whisper-cli`, for example).
 * Nothing in this build ships one: a model is 0.6–2.5 GB, and this app is
 * offline and dependency-light by decision. So the answer this build can defend
 * is "unmeasured", and that is what it prints.
 *
 * The per-sample number is word accuracy from `src/lib/ocr.ts` (1 − edits ÷
 * words) — the same harsh measurement the page reader is held to, so the two
 * reports mean the same thing.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { percent, wordAccuracy } from "../src/lib/ocr.ts";
import { normalizeTranscript } from "../src/lib/transcription.ts";

const AUDIO = /\.(m4a|mp4|aac|wav|mp3|ogg|opus|webm|flac)$/i;

/** The commands that could be an on-device engine, best known first. */
const ENGINES = ["whisper-cli", "whisper", "main"];

function foundEngine() {
  for (const name of ENGINES) {
    const probe = spawnSync(name, ["--help"], { encoding: "utf8" });
    if (!probe.error && probe.status === 0) return name;
  }
  return null;
}

const dir = resolve(process.argv[2] ?? "docs/speech-samples");
const engine = process.argv[3] ?? foundEngine();

if (engine === null || engine === undefined) {
  console.log(
    [
      "Speech-to-words accuracy report: UNMEASURED",
      "",
      "  no on-device speech engine was found on this machine, so no recording",
      "  was turned into words and no accuracy number exists for this build.",
      "  Do not quote one, and do not claim either language works.",
      "",
      "  Owner decision D1 is therefore recorded as: no language is claimed.",
      "  The reader stays optional — nothing is downloaded at install, and this",
      "  build will not offer to download a model it cannot verify.",
      "",
      "  To measure, install an offline engine (a whisper.cpp build), put typed",
      "  transcripts beside the samples, then run this script again with the",
      "  engine's command as the second argument.",
    ].join("\n"),
  );
  process.exit(0);
}

console.log(`Speech-to-words accuracy report — ${engine}`);
console.log("");

if (!existsSync(dir)) {
  console.log(`  no samples in ${dir} — nothing to measure.`);
  process.exit(0);
}

const samples = readdirSync(dir)
  .filter((name) => AUDIO.test(name))
  .sort();
if (samples.length === 0) {
  console.log(`  no recordings in ${dir} — nothing to measure.`);
  process.exit(0);
}

const rows = [];
for (const name of samples) {
  const stem = name.replace(AUDIO, "");
  const truthPath = join(dir, `${stem}.txt`);
  if (!existsSync(truthPath)) {
    console.log(
      `  ${name}: skipped — no ${stem}.txt beside it to compare with.`,
    );
    continue;
  }
  const truth = normalizeTranscript(readFileSync(truthPath, "utf8"));
  const run = spawnSync(engine, ["-f", join(dir, name), "-nt"], {
    encoding: "utf8",
  });
  if (run.error || run.status !== 0) {
    console.log(
      `  ${name}: engine failed — ${(run.stderr || run.error?.message || "unknown failure").trim()}`,
    );
    continue;
  }
  const heard = normalizeTranscript(run.stdout ?? "");
  const accuracy = wordAccuracy(truth, heard);
  rows.push({ name, accuracy });
  console.log(`  ${name}: words ${percent(accuracy)}`);
}

console.log("");
console.log("| sample | words |");
console.log("| --- | --- |");
for (const row of rows)
  console.log(`| ${row.name} | ${percent(row.accuracy)} |`);
console.log("");
console.log(
  "  words is 1 − edits ÷ the longer text, over whitespace-separated words.",
);
console.log(
  "  A sample the engine did not run on is absent, not 0% — unmeasured and wrong are different findings.",
);
