/**
 * Tests for the verify:release launcher: it must run plain `verify` with the
 * release gate flag set, and must propagate a failing child status.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RELEASE_GATE_ENV,
  releaseVerifyEnv,
  runVerifyRelease,
} from "./verify-release.mjs";

test("releaseVerifyEnv sets the release gate flag and keeps caller values", () => {
  const env = releaseVerifyEnv({ PATH: "/bin", PM_RELEASE_GATE: "0" });
  assert.equal(env.PATH, "/bin");
  assert.equal(env[RELEASE_GATE_ENV], "1");
});

test("runVerifyRelease invokes npm run verify with the release flag", () => {
  const calls = [];
  const status = runVerifyRelease(
    { npm_execpath: "/npm-cli.js", PATH: "/bin" },
    (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0 };
    },
  );

  assert.equal(status, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ["/npm-cli.js", "run", "verify"]);
  assert.equal(calls[0].options.env[RELEASE_GATE_ENV], "1");
  assert.equal(calls[0].options.env.PATH, "/bin");
});

test("runVerifyRelease returns a non-zero status when the child fails", () => {
  const status = runVerifyRelease({ npm_execpath: "/npm-cli.js" }, () => ({
    status: 7,
  }));
  assert.equal(status, 7);
});
