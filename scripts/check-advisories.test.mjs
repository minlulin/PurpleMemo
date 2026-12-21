import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  acceptedEntryProblems,
  cargoAuditVerdict,
  isExpired,
} from "./check-advisories.mjs";

const validEntry = {
  crate: "zip",
  version: "4.6.1",
  ids: ["RUSTSEC-2026-0367"],
  reason: "Revisit when the updater dependency changes.",
  expires: "2027-06-30",
};

test("an accepted advisory must carry a written reason", () => {
  assert.deepEqual(acceptedEntryProblems({ ...validEntry, reason: "   " }), [
    "has no written reason",
  ]);
  assert.deepEqual(acceptedEntryProblems(validEntry), []);
  assert.deepEqual(
    acceptedEntryProblems({ ...validEntry, expires: undefined }),
    ["has no valid expires date (YYYY-MM-DD)"],
  );
});

test("an accepted advisory fails once its expiry date has passed", () => {
  assert.equal(isExpired(validEntry, new Date("2027-06-29T12:00:00Z")), false);
  assert.equal(isExpired(validEntry, new Date("2027-07-01T12:00:00Z")), true);
  assert.equal(isExpired({ ...validEntry, expires: undefined }), true);
});

test("cargo audit with a scan banner but no finding cannot pass on a crash", () => {
  const verdict = cargoAuditVerdict(
    "Scanning Cargo.lock for vulnerabilities",
    1,
  );
  assert.equal(verdict.complete, false);
  assert.match(verdict.reason, /exited nonzero without reporting a finding/);
});

test("cargo audit findings may exit nonzero for the acceptance policy to inspect", () => {
  const output = [
    "Scanning Cargo.lock for vulnerabilities (569 crate dependencies)",
    "",
    "Crate: zip",
    "Version: 4.6.1",
    "ID: RUSTSEC-2026-0367",
  ].join("\n");
  const verdict = cargoAuditVerdict(output, 1);
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.reported, [
    { id: "RUSTSEC-2026-0367", crate: "zip", warning: false },
  ]);
});
