// Cross-layer protocol version test.
//
// The pairing wire version (Rust) and the sync-rules version (TypeScript) are
// separate numbers on purpose: wire v1 versions the pairing transport, sync
// rules v2 version the merge/update matrix. This pins both production
// constants and the checks on both sides from source, so a rename or a
// one-sided bump fails here instead of on a phone.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  createPairingSession,
  encodeOffer,
  PAIRING_OFFER_VERSION,
  parseOffer,
} from "./pairing.ts";
import { handshake, SYNC_RULES_VERSION } from "./protocol.ts";

const rust = (path: string) => readFileSync(`src-tauri/src/${path}`, "utf8");

test("wire version and sync-rules version are named and pinned separately", () => {
  const listener = rust("pairing_listener/mod.rs");
  const wire = /pub const PAIRING_WIRE_VERSION: u64 = (\d+);/.exec(listener);
  assert.ok(wire, "Rust listener must name PAIRING_WIRE_VERSION");
  assert.equal(Number(wire[1]), 1, "pairing wire stays v1");
  assert.equal(SYNC_RULES_VERSION, 2, "sync rules stay v2");
  assert.notEqual(Number(wire[1]), SYNC_RULES_VERSION);
  assert.ok(!listener.includes("PROTOCOL_VERSION"));
  assert.ok(!rust("commands/pairing.rs").includes("PROTOCOL_VERSION"));
});

test("the sealed envelope and KDF prefix stay pinned to v1", () => {
  const envelope = rust("envelope.rs");
  assert.match(envelope, /pub const ENVELOPE_VERSION: u8 = 1;/);
  assert.match(
    envelope,
    /pub const KDF_INFO_PREFIX: &str = "purple-memo-envelope-v1";/,
  );
});

test("matching sync rules are accepted and a mismatching peer is refused in plain words", () => {
  const local = {
    deviceId: "phone-91ab",
    protocolVersion: SYNC_RULES_VERSION,
    dataSchemaVersion: 28,
    generation: 1,
  };
  const desktop = { ...local, deviceId: "desktop-7f3c" };
  assert.equal(handshake(local, desktop).ok, true);
  const oldPeer = handshake(local, { ...desktop, protocolVersion: 1 });
  assert.equal(oldPeer.ok, false);
  assert.equal(oldPeer.ok ? null : oldPeer.code, "protocol-unsupported");
  assert.match(
    oldPeer.ok ? "" : oldPeer.message,
    /update both to the same version/,
  );
  // The listener's own refusal is the same shape: a plain sentence, not a
  // stack trace or a silent close.
  const hello = rust("pairing_listener/routes/hello.rs");
  assert.match(
    hello,
    /request\.protocol_version != gate\.local_protocol_version/,
  );
  assert.match(
    hello,
    /this build speaks protocol v\{\}; the peer sent v\{\}\./,
  );
});

test("the QR offer carries the sync-rules version and offer format v1", () => {
  const session = createPairingSession({
    deviceId: "11111111-1111-4111-8111-111111111111",
    endpoint: "192.168.1.20:47800",
    publicKey: "11".repeat(32),
    generation: 1,
    schemaVersion: 28,
    now: 1_800_000_000_000,
  });
  assert.equal(session.offer.version, PAIRING_OFFER_VERSION);
  assert.equal(session.offer.protocolVersion, SYNC_RULES_VERSION);
  const text = encodeOffer(session.offer);
  assert.ok(text.startsWith(`purplememo-pair://v${PAIRING_OFFER_VERSION}?`));
  const parsed = parseOffer(text);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.offer.protocolVersion, SYNC_RULES_VERSION);
  }
});
