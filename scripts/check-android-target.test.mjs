/**
 * Tests for check-android-target's release-mode decision.
 *
 * Plain `verify` may skip when the Android toolchain is absent. The release
 * gate must fail instead, whether selected by `--require` or PM_RELEASE_GATE=1.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  missingToolchainAction,
  requiresReleaseMode,
} from "./check-android-target.mjs";

test("plain verify skips an incomplete Android toolchain", () => {
  assert.equal(missingToolchainAction(["no Android NDK"], false), "skip");
});

test("release mode fails an incomplete Android toolchain", () => {
  assert.equal(missingToolchainAction(["no Android NDK"], true), "fail");
});

test("a complete toolchain runs regardless of release mode", () => {
  assert.equal(missingToolchainAction([], false), "run");
  assert.equal(missingToolchainAction([], true), "run");
});

test("release mode is selected by --require or PM_RELEASE_GATE=1", () => {
  assert.equal(requiresReleaseMode(["--require"], {}), true);
  assert.equal(requiresReleaseMode([], { PM_RELEASE_GATE: "1" }), true);
  assert.equal(requiresReleaseMode([], { PM_RELEASE_GATE: "0" }), false);
  assert.equal(requiresReleaseMode([], {}), false);
});
