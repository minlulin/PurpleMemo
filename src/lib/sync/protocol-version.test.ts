// Cross-layer protocol version test.
//
// One protocol number: the pairing wire version (Rust) equals the
// sync-rules version (TypeScript), both v2, bumped together. This pins both
// production constants and the checks on both sides from source, so a
// rename or a one-sided bump fails here instead of on a phone.

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  createPairingSession,
  encodeOffer,
  PAIRING_OFFER_VERSION,
  parseOffer,
} from "./pairing.ts";
import {
  offerPayload,
  openPairingPanel,
  type PairingTransport,
} from "./pairingPanel.ts";
import { handshake, SYNC_RULES_VERSION } from "./protocol.ts";

const rust = (path: string) => readFileSync(`src-tauri/src/${path}`, "utf8");

test("wire version equals the sync-rules version, both v2", () => {
  const listener = rust("pairing_listener/mod.rs");
  const wire = /pub const PAIRING_WIRE_VERSION: u64 = (\d+);/.exec(listener);
  assert.ok(wire, "Rust listener must name PAIRING_WIRE_VERSION");
  assert.equal(Number(wire[1]), 2, "pairing wire is v2");
  assert.equal(SYNC_RULES_VERSION, 2, "sync rules are v2");
  assert.equal(
    Number(wire[1]),
    SYNC_RULES_VERSION,
    "one protocol number, bumped together",
  );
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
    /this build speaks protocol v\{\}; the peer sent v\{\} — update both/,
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

test("an offer from another protocol version is refused before its key or endpoint", () => {
  const session = createPairingSession({
    deviceId: "11111111-1111-4111-8111-111111111111",
    endpoint: "192.168.1.20:47800",
    publicKey: "11".repeat(32),
    generation: 1,
    schemaVersion: 28,
    now: 1_800_000_000_000,
  });
  for (const version of [1, 3]) {
    const url = new URL(encodeOffer(session.offer));
    url.searchParams.set("protocol", String(version));
    // Even with a key and endpoint that would also be refused, the version
    // refusal wins: nothing in the offer is trusted or dialled first.
    url.searchParams.set("key", "nothex");
    url.searchParams.set("endpoint", "https://example.com/pair");
    const parsed = parseOffer(url.toString());
    assert.equal(parsed.ok, false, `protocol v${version} must be refused`);
    assert.equal(parsed.ok ? null : parsed.code, "protocol-unsupported");
    assert.match(parsed.ok ? "" : parsed.reason, /update both/);
  }
});

test("the production panel path mints a QR carrying protocol v2", async () => {
  const transport: PairingTransport = {
    pairingLocal: async () => ({
      deviceId: "11111111-1111-4111-8111-111111111111",
      generation: 1,
      schemaVersion: 28,
      protocolVersion: SYNC_RULES_VERSION,
      publicKey: "11".repeat(32),
      fingerprint: "1111 1111",
    }),
    pairingOpen: async () => ({
      running: true,
      port: 47800,
      endpoint: "192.168.1.20:47800",
      publicKey: "11".repeat(32),
      fingerprint: "1111 1111",
      peerDeviceId: null,
      peerPublicKey: null,
      peerFingerprint: null,
      peerHelloReceived: false,
      offerAttempts: 0,
      offerRedeemed: false,
      uploadState: null,
      uploadOps: 0,
      uploadInserted: null,
      uploadAlreadyKnown: null,
      uploadNote: null,
      syncState: null,
      syncOps: 0,
      syncApplied: null,
      syncNote: null,
      note: null,
    }),
    pairingClose: async () => {
      throw new Error("not used");
    },
    pairingStatus: async () => {
      throw new Error("not used");
    },
    batch: async () => undefined,
    peers: async () => [],
    pendingFor: async () => 0,
    discardPendingFor: async () => 0,
    pairingUploadTake: async () => null,
    pairingUploadOutcome: async () => undefined,
    existingUids: async () => [],
  };
  const state = await openPairingPanel(transport, 1_800_000_000_000);
  assert.equal(state.offer.protocolVersion, 2);
  const parsed = parseOffer(offerPayload(state));
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.offer.protocolVersion, 2);
});
