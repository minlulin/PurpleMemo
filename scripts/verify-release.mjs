#!/usr/bin/env node
/**
 * Launcher for `verify:release`.
 *
 * The audit step (`check-advisories.mjs --require`) runs before this file. This
 * launcher sets `PM_RELEASE_GATE=1` for the full `npm run verify` chain so the
 * Android APK and Android target checks fail instead of skipping when their
 * artefacts or toolchains are absent.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_GATE_ENV = "PM_RELEASE_GATE";

/** Environment for the release chain: plain `verify`, with the Android gates required. */
export function releaseVerifyEnv(env = process.env) {
  return { ...env, [RELEASE_GATE_ENV]: "1" };
}

/** Run `npm run verify` in release mode. Returns the child exit status. */
export function runVerifyRelease(env = process.env, spawn = spawnSync) {
  const childEnv = releaseVerifyEnv(env);
  const npmCli = env.npm_execpath;
  const result = npmCli
    ? spawn(process.execPath, [npmCli, "run", "verify"], {
        stdio: "inherit",
        env: childEnv,
      })
    : spawn(
        process.platform === "win32" ? "npm.cmd" : "npm",
        ["run", "verify"],
        {
          stdio: "inherit",
          env: childEnv,
          shell: process.platform === "win32",
        },
      );
  if (result.error) {
    console.error(
      `verify:release could not start npm run verify: ${result.error.message}`,
    );
  }
  return result.status ?? 1;
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exit(runVerifyRelease());
}
