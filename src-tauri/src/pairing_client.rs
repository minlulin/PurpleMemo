//! The phone's sealed client — protocol §11.6.1, Session 7 task T1.
//!
//! The listener in `pairing_listener.rs` is the desktop's half of the pairing
//! wire. This is the phone's: it sends the code-confirmed `POST /pair/request`,
//! opens the sealed `"paired"` acknowledgement, and then sends the sealed
//! `hello` that proves it holds the key it presented. Both requests are framed
//! exactly as the desktop reads them (four big-endian length bytes, then UTF-8
//! JSON), and every byte after the request is an ordinary envelope.
//!
//! **Why this lives in Rust.** The long-term key is [`PairingIdentity`], which
//! is deliberately neither `Clone` nor `Serialize` and is read from the platform
//! key store. A webview that could seal a message could also read the secret,
//! so the wire work is behind the IPC boundary and the phone's UI only ever
//! receives public facts back.
//!
//! **What the phone is allowed to dial.** The offer the person scanned is the
//! only source of an address, and it must parse as an IP `host:port` — no
//! scheme, path, userinfo or name. There is one connection per message, no
//! redirect following, and every read and write is bounded by
//! [`CLIENT_TIMEOUT`]; a desktop that stopped listening is an error, never a
//! hang.
//!
//! **Generation (D1, Option A).** The request carries no `generation`: the
//! desktop owns the data line. The sealed ack delivers the authoritative
//! `generation`, and the hello sends that value back, so the phone can never
//! deadlock a pairing by holding an older number.

use std::collections::HashMap;
use std::fmt;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value as JsonValue};

use crate::envelope::{self, OpenInput, SealInput, KEY_BYTES};
use crate::pairing_key::PairingIdentity;

/// How long any one step of a pairing may take: connect, write, read. The
/// desktop's own budget is the same number, so the phone never gives up while
/// the desktop is still answering.
pub const CLIENT_TIMEOUT: Duration = Duration::from_secs(5);

/// The whole request, not one step of it (audit H4). `CLIENT_TIMEOUT` is per
/// syscall, and the operating system resets it on every successful read, so a
/// peer that drips one byte just inside the timeout is never cut off. This is
/// checked between reads, so it cannot be reset by the peer.
pub const CLIENT_TOTAL: Duration = Duration::from_secs(12);

const REQUEST_PATH: &str = "/pair/request";
const HELLO_PATH: &str = "/pair/hello";

/// The pairing frame cap (§11.6.1), the same number `frame.ts` and the listener
/// enforce. Duplicated here because a client module must not depend on the
/// server's private helpers; a test pins the two halves against one vector.
const MAX_FRAME_BYTES: usize = 64 * 1024;

/// An HTTP head plus one frame. Anything larger is not a pairing reply.
const MAX_REPLY_BYTES: usize = MAX_FRAME_BYTES + 8 * 1024;

/// A hello counter that never repeats, across windows AND across restarts.
/// The desktop refuses a counter it has already accepted (§7.2), and since
/// the floor it keeps is device-local, this allocator must be too: a phone
/// that re-minted 1 after every launch would be refused by the very floor
/// that makes a remembered pairing safe. Seeded at boot from the device-local
/// `pairing_counter.local` row ([`seed_counter`]); persisted on every mint
/// ([`install_counter_sink`]) before the envelope it numbers is sent.
static HELLO_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Persistence for the outbound floor. Called with the freshly minted
/// value, before the envelope carrying it is sent. The production sink
/// blocks on the connection (see `install_counter_persistence`): the
/// desktop's floor is raised fail-closed, so a skipped flush here is a
/// replay lockout after the next restart. A sink that still cannot write
/// (disk error, closed database) reports and returns — the in-memory
/// counter is already ahead, and the next mint retries with a higher
/// value. Never fails the mint.
type CounterSink = std::sync::Arc<dyn Fn(u64) + Send + Sync>;

static COUNTER_SINK: Mutex<Option<CounterSink>> = Mutex::new(None);

/// Seed the allocator from the stored floor. Idempotent and monotonic —
/// `max`, never a decrease — so a retry of boot can re-seed freely.
pub(crate) fn seed_counter(floor: u64) {
    HELLO_COUNTER.fetch_max(floor, Ordering::SeqCst);
}

/// Install the persistence sink. Replaces any previous sink (boot installs
/// once per process; a retry of boot re-installs the same one).
pub(crate) fn install_counter_sink(sink: CounterSink) {
    *COUNTER_SINK.lock().unwrap_or_else(|e| e.into_inner()) = Some(sink);
}

/// The next counter to use. Strictly monotonic across windows and, once the
/// boot seed has run, across restarts.
pub fn next_hello_counter() -> u64 {
    let next = HELLO_COUNTER.fetch_add(1, Ordering::SeqCst) + 1;
    if let Some(sink) = COUNTER_SINK
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
    {
        sink(next);
    }
    next
}

/// Why a pairing step failed.
///
/// `code` is the wire's own `reason` when the desktop refused (`wrong-code`,
/// `expired`, `unpaired`, …), so the UI can show the protocol's words instead
/// of inventing a second wording. The rest are this module's: `endpoint` (the
/// address is not dialable), `unreachable`, `timeout`, `malformed` (the reply is
/// not a frame / not JSON / not the expected message), `sealed` (the local
/// envelope would not build).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingClientError {
    pub code: String,
    pub message: String,
}

impl PairingClientError {
    fn local(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }

    fn refused(refusal: envelope::Refusal) -> Self {
        Self {
            code: refusal.code().to_string(),
            message: refusal.message(),
        }
    }
}

impl fmt::Display for PairingClientError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

/// What the phone knows from the desktop's offer (§11.1) — and the only address
/// this module will ever dial.
#[derive(Debug, Clone)]
pub struct PairingTarget<'a> {
    /// The offer's `host:port`, e.g. `192.168.1.5:8788`.
    pub endpoint: &'a str,
    pub pairing_id: &'a str,
    /// The desktop's long-term public key, hex, as the QR carried it (§11.2).
    pub desktop_public_key: &'a str,
    /// The six digits from the desktop's screen.
    pub code: &'a str,
}

/// The phone's own facts. They come from the local database and build, never
/// from the webview's copy of the offer.
#[derive(Debug, Clone)]
pub struct PhoneFacts<'a> {
    pub device_id: &'a str,
    pub protocol_version: u64,
    pub schema_version: u64,
}

/// The desktop's authoritative values, opened from the sealed `"paired"` ack.
/// These are what the phone stores as its pin (§11.2) and as its data line
/// (§10.2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingAck {
    pub pairing_id: String,
    pub desktop_device_id: String,
    pub generation: u64,
    pub schema_version: u64,
    pub protocol_version: u64,
}

/// Send the code-confirmed rendezvous, open the sealed ack, and return the
/// desktop's facts. This proves the desktop holds the key the offer named; it
/// proves nothing yet about the phone's own key possession — that is
/// [`send_hello`].
pub fn request_pairing(
    target: &PairingTarget<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
) -> Result<PairingAck, PairingClientError> {
    let body = frame(&request_body(target, facts, identity).to_string())?;
    let reply = post(target.endpoint, REQUEST_PATH, &body)?;
    let wire = reply
        .get("envelope")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| {
            PairingClientError::local(
                "malformed",
                "the desktop's reply carries no sealed acknowledgement.",
            )
        })?;

    // The ack is the first message from a device whose id the phone does not
    // know yet. Its `from` is read from the header only to name the expected
    // sender — the header is the AEAD's associated data, so an altered sender
    // fails the tag rather than being believed.
    let sender = claimed_sender(wire)?;
    let desktop_key = desktop_key(target.desktop_public_key)?;
    let opened = envelope::open(OpenInput {
        secret: identity.secret(),
        peer_public: &desktop_key,
        local_device_id: facts.device_id,
        expected_from: &sender,
        last_counter: 0,
        pairing_id: Some(target.pairing_id),
        raw: wire,
    })
    .map_err(PairingClientError::refused)?;

    if opened.message.get("kind").and_then(JsonValue::as_str) != Some("paired") {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's acknowledgement is not a pairing acknowledgement.",
        ));
    }
    let pairing_id = string_field(&opened.message, "pairingId")?;
    if pairing_id != target.pairing_id {
        return Err(PairingClientError::local(
            "pairing-mismatch",
            "the acknowledgement belongs to a different pairing.",
        ));
    }
    let desktop_device_id = string_field(&opened.message, "deviceId")?;
    if desktop_device_id != opened.header.from {
        return Err(PairingClientError::local(
            "malformed",
            "the acknowledgement's sender and device id disagree.",
        ));
    }
    // One protocol number (wire v2 = sync rules v2): an ack from another
    // build line is refused here, before any PairingAck is handed back and
    // before the sealed hello — never stored as a pin that cannot sync.
    let protocol_version = number_field(&opened.message, "protocolVersion")?;
    if protocol_version != facts.protocol_version {
        return Err(PairingClientError::local(
            "protocol-unsupported",
            format!(
                "this phone speaks protocol v{}; the desktop sent v{protocol_version} — update both devices to the same version, then pair again.",
                facts.protocol_version
            ),
        ));
    }
    let schema_version = number_field(&opened.message, "schemaVersion")?;
    if schema_version != facts.schema_version {
        return Err(PairingClientError::local(
            "schema-mismatch",
            format!(
                "the peers hold schema v{} and v{schema_version} — update both devices to the same version, then pair again.",
                facts.schema_version
            ),
        ));
    }
    Ok(PairingAck {
        pairing_id,
        desktop_device_id,
        generation: number_field(&opened.message, "generation")?,
        schema_version,
        protocol_version,
    })
}

/// Send the sealed hello that proves this phone holds the key it presented, and
/// open the desktop's sealed acknowledgement. Only after this does the desktop
/// report key possession — and only after that may the person's pin be written
/// (wave 1 N1). The hello's `generation` is the ack's, never the phone's own
/// remembered value (Option A).
pub fn send_hello(
    target: &PairingTarget<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    ack: &PairingAck,
    counter: u64,
) -> Result<(), PairingClientError> {
    let message = json!({
        "kind": "hello",
        "deviceId": facts.device_id,
        "pairingId": ack.pairing_id,
        "protocolVersion": facts.protocol_version,
        "schemaVersion": facts.schema_version,
        "generation": ack.generation,
    });
    let desktop_key = desktop_key(target.desktop_public_key)?;
    let wire = envelope::seal(SealInput {
        secret: identity.secret(),
        peer_public: &desktop_key,
        from: facts.device_id,
        to: &ack.desktop_device_id,
        message_id: &format!("hello:{counter}"),
        counter,
        message: &message,
        pairing_id: Some(ack.pairing_id.as_str()),
        nonce: None,
        ephemeral_secret: None,
    })
    .map_err(|message| PairingClientError::local("sealed", message))?;

    let reply = post(target.endpoint, HELLO_PATH, &frame(&wire)?)?;
    let reply_wire = reply
        .get("envelope")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| {
            PairingClientError::local("malformed", "the desktop's hello reply is not sealed.")
        })?;
    let opened = envelope::open(OpenInput {
        secret: identity.secret(),
        peer_public: &desktop_key,
        local_device_id: facts.device_id,
        expected_from: &ack.desktop_device_id,
        last_counter: 0,
        pairing_id: Some(ack.pairing_id.as_str()),
        raw: reply_wire,
    })
    .map_err(PairingClientError::refused)?;
    if opened.message.get("kind").and_then(JsonValue::as_str) != Some("ack") {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's hello reply is not an acknowledgement.",
        ));
    }
    let accepted = opened
        .message
        .get("accepted")
        .and_then(JsonValue::as_str)
        .unwrap_or_default();
    if accepted.is_empty() {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's acknowledgement names no message.",
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The §8.4 pull: request a batch, acknowledge it, acknowledge the whole.
// ---------------------------------------------------------------------------

/// §8.4's endpoint, beside the rendezvous and the hello.
const SNAPSHOT_PATH: &str = "/pair/snapshot";

/// The desktop as this phone pinned it (§11.2), plus the build and data line
/// both sides agreed on at the hello (Option A, D1).
#[derive(Debug, Clone)]
pub struct SnapshotPull<'a> {
    pub endpoint: &'a str,
    pub pairing_id: &'a str,
    pub desktop_public_key: &'a str,
    pub desktop_device_id: &'a str,
    /// The generation the ack delivered. Admission compares it to its own; the
    /// phone never chooses it, it only echoes what it was given.
    pub generation: u64,
}

/// FixWave Session 3: durable per-pairing phone reply floor hooks, installed
/// once at boot by `commands::install_counter_persistence`. Without them (unit
/// tests constructing a bare `ReplyCounter`) the counter stays in memory.
type ReplyFloorLoader =
    std::sync::Arc<dyn Fn(&str) -> crate::pairing_counter::FloorRead + Send + Sync>;
/// Persist one floor advance. `Err` refuses the envelope (fail closed): an
/// accepted-but-unpersisted floor re-opens replay after a restart, so the
/// saver must be able to say no — log-and-accept is not an option here.
type ReplyFloorSaver = std::sync::Arc<dyn Fn(&str, u64) -> Result<(), String> + Send + Sync>;
static REPLY_FLOOR_LOADER: Mutex<Option<ReplyFloorLoader>> = Mutex::new(None);
static REPLY_FLOOR_SAVER: Mutex<Option<ReplyFloorSaver>> = Mutex::new(None);

pub(crate) fn install_reply_floor(loader: ReplyFloorLoader, saver: ReplyFloorSaver) {
    *REPLY_FLOOR_LOADER
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(loader);
    *REPLY_FLOOR_SAVER
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(saver);
}

/// The highest desktop counter this build has accepted, per pairing.
///
/// §7.2 needs the highest counter *already accepted*, and that has to live on
/// this side of the IPC boundary: a webview allowed to pass `last_counter`
/// could pass 0 and accept a replay. So the number is kept here, in Rust, and
/// every sealed reply the phone opens advances it. When the durable loader is
/// installed the floor comes from `pairing_counter.<pairing_id>` and every
/// advance is written back; a window restart no longer retires it.
#[derive(Default)]
pub struct ReplyCounter {
    inner: Mutex<HashMap<String, u64>>,
    /// Per-instance hooks for failure-injection tests; production uses the
    /// process-wide pair installed at boot. `None` means "use the global".
    loader: Option<ReplyFloorLoader>,
    saver: Option<ReplyFloorSaver>,
}

/// What one `accept` decided. `PersistFailed` is distinct from `Replay`:
/// the envelope was fresh, but its floor could not be made durable, so it
/// is refused WITHOUT being recorded — a retry of the same exchange (the
/// desktop mints a new counter) can still land once storage recovers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AcceptOutcome {
    Accepted,
    Replay,
    PersistFailed,
}

impl ReplyCounter {
    #[cfg(test)]
    fn with_hooks(loader: ReplyFloorLoader, saver: ReplyFloorSaver) -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
            loader: Some(loader),
            saver: Some(saver),
        }
    }

    fn load(&self, pairing_id: &str) -> crate::pairing_counter::FloorRead {
        let loader = match &self.loader {
            Some(loader) => Some(loader.clone()),
            None => REPLY_FLOOR_LOADER
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone(),
        };
        match loader {
            Some(loader) => loader(pairing_id),
            None => crate::pairing_counter::FloorRead::Absent,
        }
    }

    /// The highest counter accepted from `pairing_id`, or 0 for a fresh pull.
    pub fn last(&self, pairing_id: &str) -> u64 {
        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(seen) = inner.get(pairing_id) {
            return *seen;
        }
        match self.load(pairing_id) {
            crate::pairing_counter::FloorRead::Value(value) => {
                inner.insert(pairing_id.to_string(), value);
                value
            }
            crate::pairing_counter::FloorRead::Absent => 0,
            // Fail closed: an unreadable floor cannot be treated as zero.
            crate::pairing_counter::FloorRead::Unreadable => u64::MAX,
        }
    }

    /// Record `counter`, durably first. A replay (or a jump outside the
    /// sanity cap, or an unreadable stored floor) is `Replay`; a saver
    /// failure is `PersistFailed` and records NOTHING — neither in memory
    /// nor on disk — so the envelope is not accepted and the exchange can
    /// be retried. Persisting before the in-memory insert also means a
    /// crash between the two can only leave the durable floor ahead,
    /// which refuses replays rather than admitting them.
    fn accept(&self, pairing_id: &str, counter: u64) -> AcceptOutcome {
        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        let seen = match inner.get(pairing_id) {
            Some(seen) => *seen,
            None => match self.load(pairing_id) {
                crate::pairing_counter::FloorRead::Value(value) => value,
                crate::pairing_counter::FloorRead::Absent => 0,
                crate::pairing_counter::FloorRead::Unreadable => return AcceptOutcome::Replay,
            },
        };
        if !crate::pairing_counter::within_counter_jump(seen, counter) {
            return AcceptOutcome::Replay;
        }
        let saver = match &self.saver {
            Some(saver) => Some(saver.clone()),
            None => REPLY_FLOOR_SAVER
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .clone(),
        };
        if let Some(saver) = saver {
            if let Err(error) = saver(pairing_id, counter) {
                eprintln!(
                    "purple-memo: could not persist the phone reply floor ({error}); \
                     refusing the envelope so it can be retried"
                );
                return AcceptOutcome::PersistFailed;
            }
        }
        inner.insert(pairing_id.to_string(), counter);
        AcceptOutcome::Accepted
    }
}

/// The one process-wide set of counters. The pull commands are per-call, so the
/// replay state outlives them here rather than in the webview.
pub fn process_counters() -> &'static ReplyCounter {
    static COUNTERS: OnceLock<ReplyCounter> = OnceLock::new();
    COUNTERS.get_or_init(ReplyCounter::default)
}

/// Ask for one batch (§8.4). Batch 0 starts a pull: it retires the pairing's
/// counters and takes whatever snapshot the desktop holds now, because an
/// interrupted pull is re-taken from the start, never resumed from the middle.
pub fn request_snapshot(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
    batch: u64,
) -> Result<JsonValue, PairingClientError> {
    let reply = exchange(
        pull,
        facts,
        identity,
        counters,
        &json!({
            "kind": "snapshot-request",
            "batch": batch,
            "pairingId": pull.pairing_id,
            "protocolVersion": facts.protocol_version,
            "schemaVersion": facts.schema_version,
            "generation": pull.generation,
        }),
    )?;
    if reply.get("kind").and_then(JsonValue::as_str) != Some("snapshot") {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply is not a snapshot batch.",
        ));
    }
    // The batch the phone asked for. A reply that names a different index would
    // be staged under the wrong one, so it is refused rather than renumbered.
    if reply.get("batch").and_then(JsonValue::as_u64) != Some(batch) {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop answered with a different batch than the one requested.",
        ));
    }
    if reply.get("pairingId").and_then(JsonValue::as_str) != Some(pull.pairing_id) {
        return Err(PairingClientError::local(
            "pairing-mismatch",
            "that batch belongs to a different pairing.",
        ));
    }
    if reply.get("total").and_then(JsonValue::as_u64).unwrap_or(0) == 0 {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's snapshot names no batches.",
        ));
    }
    Ok(reply)
}

/// Tell the desktop one batch was staged. Nothing is applied on this side, so
/// this is bookkeeping — it is what lets the desktop refuse a duplicate
/// acknowledgement and an adoption that skipped a batch.
pub fn acknowledge_batch(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
    batch: u64,
) -> Result<(), PairingClientError> {
    exchange(
        pull,
        facts,
        identity,
        counters,
        &json!({
            "kind": "applied",
            "batch": batch,
            "pairingId": pull.pairing_id,
            "protocolVersion": facts.protocol_version,
            "schemaVersion": facts.schema_version,
            "generation": pull.generation,
        }),
    )?;
    Ok(())
}

/// Tell the desktop the whole snapshot was applied, with the counts the §9.3
/// summary shows. The desktop refuses this unless every batch was acknowledged
/// first: "applied the last one" is not "applied all of them" (§8.4).
pub fn acknowledge_snapshot(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
    rows: u64,
    tombstones: u64,
) -> Result<(), PairingClientError> {
    exchange(
        pull,
        facts,
        identity,
        counters,
        &json!({
            "kind": "adopted",
            "pairingId": pull.pairing_id,
            "protocolVersion": facts.protocol_version,
            "schemaVersion": facts.schema_version,
            "generation": pull.generation,
            "counts": { "rows": rows, "tombstones": tombstones },
        }),
    )?;
    Ok(())
}

/// §9.1's route, beside the snapshot's.
const UPLOAD_PATH: &str = "/pair/upload";

/// Send one batch of this phone's own records (§9.1). Batch 0 begins an
/// upload: it retires the pairing's reply counters, exactly as a pull does —
/// a window's `send_counter` begins again at 1, so the counters a previous
/// window left behind would refuse this window's first sealed verdict. The
/// retirement is safe for the same reason the pull's is: every reply this
/// transfer acts on is checked by kind or reason before it is believed, so a
/// replayed pull reply cannot pass as an upload verdict.
pub fn send_upload_batch(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
    batch: u64,
    total: u64,
    ops: &[JsonValue],
) -> Result<(), PairingClientError> {
    let reply = exchange_on(
        pull,
        facts,
        identity,
        counters,
        UPLOAD_PATH,
        "upload",
        &json!({
            "kind": "upload",
            "batch": batch,
            "total": total,
            "ops": ops,
            "pairingId": pull.pairing_id,
            "protocolVersion": facts.protocol_version,
            "schemaVersion": facts.schema_version,
            "generation": pull.generation,
        }),
    )?;
    if reply.get("reason").and_then(JsonValue::as_str) != Some("staged") {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply does not stage the batch.",
        ));
    }
    if reply.get("batch").and_then(JsonValue::as_u64) != Some(batch) {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop staged a different batch than the one sent.",
        ));
    }
    Ok(())
}

/// Tell the desktop every batch was sent (§9.1). The desktop refuses this
/// unless all of them are staged, so a resolved commit means the whole
/// upload is on the desktop — staged, not yet applied.
pub fn send_upload_commit(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
) -> Result<(), PairingClientError> {
    let reply = exchange_on(
        pull,
        facts,
        identity,
        counters,
        UPLOAD_PATH,
        "upload",
        &json!({
            "kind": "upload-commit",
            "pairingId": pull.pairing_id,
            "protocolVersion": facts.protocol_version,
            "schemaVersion": facts.schema_version,
            "generation": pull.generation,
        }),
    )?;
    if reply.get("reason").and_then(JsonValue::as_str) != Some("upload-committed") {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply does not commit the upload.",
        ));
    }
    Ok(())
}

/// Ask what the desktop's apply decided (§9.1). The reply is sealed — the one
/// upload answer this phone acts on — so its kind and pairing are checked the
/// way a snapshot batch's are, and the process-wide counter guards its replay.
pub fn poll_upload_status(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
) -> Result<JsonValue, PairingClientError> {
    let reply = exchange_on(
        pull,
        facts,
        identity,
        counters,
        UPLOAD_PATH,
        "upload",
        &json!({
            "kind": "upload-status",
            "pairingId": pull.pairing_id,
            "protocolVersion": facts.protocol_version,
            "schemaVersion": facts.schema_version,
            "generation": pull.generation,
        }),
    )?;
    if reply.get("kind").and_then(JsonValue::as_str) != Some("upload-status") {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply is not an upload verdict.",
        ));
    }
    if reply.get("pairingId").and_then(JsonValue::as_str) != Some(pull.pairing_id) {
        return Err(PairingClientError::local(
            "pairing-mismatch",
            "that verdict belongs to a different pairing.",
        ));
    }
    Ok(reply)
}

/// §6's route, beside the upload's: one exchange, both directions.
const SYNC_PATH: &str = "/pair/sync";

/// Send one batch of this phone's operations (§6.2). Batch 0 retires the
/// pairing's reply counters for the pull's reason: a window's `send_counter`
/// begins again at 1, so the counters a previous window left behind would
/// refuse this window's first sealed `sync-ops` reply.
pub fn send_sync_push(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
    batch: u64,
    total: u64,
    ops: &[JsonValue],
) -> Result<(), PairingClientError> {
    let reply = exchange_on(
        pull,
        facts,
        identity,
        counters,
        SYNC_PATH,
        "sync",
        &json!({
            "kind": "sync-push",
            "batch": batch,
            "total": total,
            "ops": ops,
            "pairingId": pull.pairing_id,
            "protocolVersion": facts.protocol_version,
            "schemaVersion": facts.schema_version,
            "generation": pull.generation,
        }),
    )?;
    if reply.get("reason").and_then(JsonValue::as_str) != Some("staged") {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply does not stage the batch.",
        ));
    }
    if reply.get("batch").and_then(JsonValue::as_u64) != Some(batch) {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop staged a different batch than the one sent.",
        ));
    }
    Ok(())
}

/// Tell the desktop every pushed batch was sent (§6.2). Resolving means the
/// whole push is staged — not applied.
pub fn send_sync_commit(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
) -> Result<(), PairingClientError> {
    let reply = exchange_on(
        pull,
        facts,
        identity,
        counters,
        SYNC_PATH,
        "sync",
        &json!({
            "kind": "sync-commit",
            "pairingId": pull.pairing_id,
            "protocolVersion": facts.protocol_version,
            "schemaVersion": facts.schema_version,
            "generation": pull.generation,
        }),
    )?;
    if reply.get("reason").and_then(JsonValue::as_str) != Some("sync-committed") {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply does not commit the push.",
        ));
    }
    Ok(())
}

/// Ask for one batch of the desktop's own operations after `afterSeq` (§6.3).
/// The reply is sealed and carries a process-wide counter, so a replayed
/// `sync-ops` cannot pass as a fresh batch. Batch 0 retires the pairing's
/// reply counters for the push's reason: a window's `send_counter` begins
/// again at 1, so the counters a previous window left behind would refuse
/// this window's first sealed `sync-ops` reply. The push cannot be relied
/// on to have retired them first — a session with nothing to push never
/// sends one — so the pull retires them itself.
pub fn pull_sync_ops(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
    batch: u64,
    after_seq: u64,
) -> Result<JsonValue, PairingClientError> {
    let reply = exchange_on(
        pull,
        facts,
        identity,
        counters,
        SYNC_PATH,
        "sync",
        &json!({
            "kind": "sync-pull",
            "batch": batch,
            "afterSeq": after_seq,
            "pairingId": pull.pairing_id,
            "protocolVersion": facts.protocol_version,
            "schemaVersion": facts.schema_version,
            "generation": pull.generation,
        }),
    )?;
    if reply.get("kind").and_then(JsonValue::as_str) != Some("sync-ops") {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply is not a batch of operations.",
        ));
    }
    if reply.get("pairingId").and_then(JsonValue::as_str) != Some(pull.pairing_id) {
        return Err(PairingClientError::local(
            "pairing-mismatch",
            "that batch belongs to a different pairing.",
        ));
    }
    Ok(reply)
}

/// Report that this phone applied the desktop's operations through `throughSeq`
/// (§6.5). The ack is plain: nothing in it is acted on — a forged one only
/// makes the desktop record an ack the phone then sends again.
pub fn send_sync_applied(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
    through_seq: u64,
) -> Result<(), PairingClientError> {
    let reply = exchange_on(
        pull,
        facts,
        identity,
        counters,
        SYNC_PATH,
        "sync",
        &json!({
            "kind": "sync-applied",
            "throughSeq": through_seq,
            "pairingId": pull.pairing_id,
            "protocolVersion": facts.protocol_version,
            "schemaVersion": facts.schema_version,
            "generation": pull.generation,
        }),
    )?;
    if reply.get("reason").and_then(JsonValue::as_str) != Some("sync-applied") {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply does not record the acknowledgement.",
        ));
    }
    Ok(())
}

/// Ask what the desktop's engine decided about this phone's push (§6). Sealed,
/// like the upload's verdict, and checked by kind and pairing before belief.
pub fn poll_sync_status(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
) -> Result<JsonValue, PairingClientError> {
    let reply = exchange_on(
        pull,
        facts,
        identity,
        counters,
        SYNC_PATH,
        "sync",
        &json!({
            "kind": "sync-status",
            "pairingId": pull.pairing_id,
            "protocolVersion": facts.protocol_version,
            "schemaVersion": facts.schema_version,
            "generation": pull.generation,
        }),
    )?;
    if reply.get("kind").and_then(JsonValue::as_str) != Some("sync-status") {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply is not a sync verdict.",
        ));
    }
    if reply.get("pairingId").and_then(JsonValue::as_str) != Some(pull.pairing_id) {
        return Err(PairingClientError::local(
            "pairing-mismatch",
            "that verdict belongs to a different pairing.",
        ));
    }
    Ok(reply)
}

/// Seal one message, post it, and open whatever the desktop sealed back.
///
/// A `snapshot-request` is answered with a sealed batch; `applied` and `adopted`
/// are answered with an ordinary accepted reply, which carries no counter to
/// guard because nothing in it is acted on — a forged `ok` only makes the phone
/// send the next message, which the desktop then refuses on its own terms.
///
/// `path` and `label` are the route's own: the §9.1 upload rides the same
/// exchange on its own route, and its `upload-status` reply IS acted on — it is
/// sealed, and `poll_upload_status` checks its kind before believing it.
fn exchange(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
    message: &JsonValue,
) -> Result<JsonValue, PairingClientError> {
    exchange_on(
        pull,
        facts,
        identity,
        counters,
        SNAPSHOT_PATH,
        "snapshot",
        message,
    )
}

fn exchange_on(
    pull: &SnapshotPull<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
    counters: &ReplyCounter,
    path: &str,
    label: &str,
    message: &JsonValue,
) -> Result<JsonValue, PairingClientError> {
    let counter = next_hello_counter();
    let desktop_key = desktop_key(pull.desktop_public_key)?;
    let wire = envelope::seal(SealInput {
        secret: identity.secret(),
        peer_public: &desktop_key,
        from: facts.device_id,
        to: pull.desktop_device_id,
        message_id: &format!("{label}:{counter}"),
        counter,
        message,
        pairing_id: Some(pull.pairing_id),
        nonce: None,
        ephemeral_secret: None,
    })
    .map_err(|message| PairingClientError::local("sealed", message))?;

    let reply = post(pull.endpoint, path, &frame(&wire)?)?;
    // `applied` and `adopted` are answered with an ordinary accepted reply, not
    // a sealed one: nothing in it is acted on, so there is no counter to guard.
    let Some(reply_wire) = reply.get("envelope").and_then(JsonValue::as_str) else {
        return Ok(reply);
    };
    let opened = envelope::open(OpenInput {
        secret: identity.secret(),
        peer_public: &desktop_key,
        local_device_id: facts.device_id,
        expected_from: pull.desktop_device_id,
        last_counter: counters.last(pull.pairing_id),
        pairing_id: Some(pull.pairing_id),
        raw: reply_wire,
    })
    .map_err(PairingClientError::refused)?;
    match counters.accept(pull.pairing_id, opened.header.counter) {
        AcceptOutcome::Accepted => {}
        AcceptOutcome::Replay => {
            return Err(PairingClientError::local(
                "replayed",
                "the desktop re-used an envelope counter in this pull (§7.2).",
            ));
        }
        // Fail closed, retryable: the envelope is NOT accepted and nothing
        // was recorded, so running the sync again is safe once the floor
        // can be written.
        AcceptOutcome::PersistFailed => {
            return Err(PairingClientError::local(
                "floor-persist",
                "this phone could not save its sync position, so the reply was not accepted. Try the sync again.",
            ));
        }
    }
    Ok(opened.message)
}

/// The request body the desktop's `POST /pair/request` accepts (§11.6.1). No
/// `generation` (Option A, D1); the desktop ignores one if an older client
/// sends it, so this is a narrowing, not a wire break.
fn request_body(
    target: &PairingTarget<'_>,
    facts: &PhoneFacts<'_>,
    identity: &PairingIdentity,
) -> JsonValue {
    json!({
        "deviceId": facts.device_id,
        "publicKey": identity.public_key_hex(),
        "pairingId": target.pairing_id,
        "code": target.code,
        "protocolVersion": facts.protocol_version,
        "schemaVersion": facts.schema_version,
    })
}

/// One request, one reply. The desktop's server requires `Content-Length`,
/// refuses chunked bodies and always closes the connection, so this client
/// sends exactly that shape and reads to EOF.
fn post(endpoint: &str, path: &str, body: &[u8]) -> Result<JsonValue, PairingClientError> {
    post_within(endpoint, path, body, Instant::now() + CLIENT_TOTAL)
}

/// [`post`] with an explicit total deadline, so a test can use a short one
/// instead of waiting [`CLIENT_TOTAL`] seconds.
fn post_within(
    endpoint: &str,
    path: &str,
    body: &[u8],
    deadline: Instant,
) -> Result<JsonValue, PairingClientError> {
    let address = endpoint_address(endpoint)?;
    let mut stream = TcpStream::connect_timeout(&address, CLIENT_TIMEOUT).map_err(|error| {
        if error.kind() == std::io::ErrorKind::TimedOut {
            PairingClientError::local(
                "timeout",
                format!("the desktop at {endpoint} did not answer in time."),
            )
        } else {
            PairingClientError::local(
                "unreachable",
                format!("could not reach the desktop at {endpoint}: {error}"),
            )
        }
    })?;
    stream
        .set_read_timeout(Some(CLIENT_TIMEOUT))
        .map_err(|error| PairingClientError::local("unreachable", error.to_string()))?;
    stream
        .set_write_timeout(Some(CLIENT_TIMEOUT))
        .map_err(|error| PairingClientError::local("unreachable", error.to_string()))?;

    let head = format!(
        "POST {path} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/octet-stream\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n",
        endpoint,
        body.len()
    );
    stream
        .write_all(head.as_bytes())
        .and_then(|()| stream.write_all(body))
        .and_then(|()| stream.flush())
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::TimedOut {
                PairingClientError::local("timeout", "the desktop stopped reading the request.")
            } else {
                PairingClientError::local(
                    "unreachable",
                    format!("the pairing request could not be sent: {error}"),
                )
            }
        })?;

    // Read in bounded chunks and check the total deadline between them. The
    // per-read timeout alone lets a trickling peer hold this command (and the
    // UI thread that awaited it) open indefinitely — each byte arrives just
    // inside the timeout, so the kernel never reports one.
    let mut raw = Vec::new();
    let mut chunk = [0u8; 8 * 1024];
    loop {
        if Instant::now() >= deadline {
            return Err(PairingClientError::local(
                "timeout",
                "the desktop did not finish its reply in time.",
            ));
        }
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                raw.extend_from_slice(&chunk[..read]);
                if raw.len() > MAX_REPLY_BYTES {
                    return Err(PairingClientError::local(
                        "malformed",
                        "the desktop's reply is larger than a pairing reply may be.",
                    ));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) =>
            {
                return Err(PairingClientError::local(
                    "timeout",
                    "the desktop did not finish its reply in time.",
                ))
            }
            Err(error) => {
                return Err(PairingClientError::local(
                    "malformed",
                    format!("the desktop's reply could not be read: {error}"),
                ))
            }
        }
    }

    let (status, payload) = split_response(&raw)?;
    let text = decode_frame(payload)?;
    let reply: JsonValue = serde_json::from_str(&text)
        .map_err(|_| PairingClientError::local("malformed", "the desktop's reply is not JSON."))?;
    let ok = reply.get("ok").and_then(JsonValue::as_bool);
    if ok == Some(false) {
        let reason = reply
            .get("reason")
            .and_then(JsonValue::as_str)
            .unwrap_or("refused");
        let message = reply
            .get("message")
            .and_then(JsonValue::as_str)
            .unwrap_or("the desktop refused this pairing.");
        return Err(PairingClientError {
            code: reason.to_string(),
            message: message.to_string(),
        });
    }
    if ok != Some(true) {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply does not say whether it was accepted.",
        ));
    }
    if status != 200 {
        return Err(PairingClientError::local(
            "unexpected",
            format!("the desktop answered HTTP {status}."),
        ));
    }
    Ok(reply)
}

/// The offer's address, and nothing else. Parsed as an IP socket address so a
/// scheme, path, userinfo or hostname is refused before any socket exists.
fn endpoint_address(endpoint: &str) -> Result<SocketAddr, PairingClientError> {
    endpoint.parse::<SocketAddr>().map_err(|_| {
        PairingClientError::local(
            "endpoint",
            "the pairing code's address is not an IP host:port this app can dial.",
        )
    })
}

fn desktop_key(hex: &str) -> Result<[u8; KEY_BYTES], PairingClientError> {
    let bytes = envelope::from_hex(hex)
        .filter(|bytes| bytes.len() == KEY_BYTES)
        .ok_or_else(|| {
            PairingClientError::local(
                "malformed",
                "the pairing code does not carry a 32-byte desktop key.",
            )
        })?;
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(&bytes);
    Ok(key)
}

/// The sender a wire string claims. Used only as the expected sender of the
/// first message, where the AEAD tag is the real proof: a changed `from` fails
/// the tag, and a message sealed by anyone without the offered peer's key never
/// opens at all.
fn claimed_sender(wire: &str) -> Result<String, PairingClientError> {
    let value: JsonValue = serde_json::from_str(wire).map_err(|_| {
        PairingClientError::local(
            "malformed",
            "the desktop's acknowledgement is not an envelope.",
        )
    })?;
    value
        .get("header")
        .and_then(|header| header.get("from"))
        .and_then(JsonValue::as_str)
        .map(str::to_string)
        .ok_or_else(|| {
            PairingClientError::local("malformed", "the acknowledgement names no sender.")
        })
}

fn string_field(message: &JsonValue, key: &str) -> Result<String, PairingClientError> {
    message
        .get(key)
        .and_then(JsonValue::as_str)
        .map(str::to_string)
        .ok_or_else(|| {
            PairingClientError::local("malformed", format!("the acknowledgement has no {key}."))
        })
}

fn number_field(message: &JsonValue, key: &str) -> Result<u64, PairingClientError> {
    message.get(key).and_then(JsonValue::as_u64).ok_or_else(|| {
        PairingClientError::local("malformed", format!("the acknowledgement has no {key}."))
    })
}

fn split_response(raw: &[u8]) -> Result<(u16, &[u8]), PairingClientError> {
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| {
            PairingClientError::local("malformed", "the desktop's reply has no HTTP head.")
        })?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| {
            PairingClientError::local("malformed", "the desktop's reply has no HTTP status.")
        })?;
    Ok((status, &raw[split + 4..]))
}

/// The four-byte big-endian length prefix both halves speak (§11.6.1).
fn frame(text: &str) -> Result<Vec<u8>, PairingClientError> {
    let body = text.as_bytes();
    if body.len() > MAX_FRAME_BYTES {
        return Err(PairingClientError::local(
            "malformed",
            format!("a pairing message is limited to {MAX_FRAME_BYTES} bytes."),
        ));
    }
    let mut framed = Vec::with_capacity(4 + body.len());
    framed.extend_from_slice(&(body.len() as u32).to_be_bytes());
    framed.extend_from_slice(body);
    Ok(framed)
}

fn decode_frame(body: &[u8]) -> Result<String, PairingClientError> {
    if body.len() < 4 {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply is not a framed message.",
        ));
    }
    let length = u32::from_be_bytes([body[0], body[1], body[2], body[3]]) as usize;
    if length > MAX_FRAME_BYTES || body.len() - 4 != length {
        return Err(PairingClientError::local(
            "malformed",
            "the desktop's reply is not one framed message.",
        ));
    }
    String::from_utf8(body[4..].to_vec())
        .map_err(|_| PairingClientError::local("malformed", "the desktop's reply is not UTF-8."))
}

// ---------------------------------------------------------------------------
// Tests — a real listener window on loopback, real crypto, no stubs.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pairing_listener::{
        PairingListenerState, PairingOffer, PairingWindow, SnapshotSource, PAIRING_WIRE_VERSION,
    };
    use crate::pairing_snapshot::{Snapshot, SnapshotRow, Stamp};
    use std::net::TcpListener;
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    const DESKTOP_ID: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const PHONE_ID: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const PAIRING_ID: &str = "pair-1";
    const CODE: &str = "123456";
    const DESKTOP_SECRET: [u8; KEY_BYTES] = [0x11u8; KEY_BYTES];
    const PHONE_SECRET: [u8; KEY_BYTES] = [0x22u8; KEY_BYTES];

    fn phone_identity() -> PairingIdentity {
        PairingIdentity::from_secret(PHONE_SECRET)
    }

    /// Audit H4: a peer that drips one byte just inside `CLIENT_TIMEOUT` never
    /// trips the per-read timeout, so the command would wait forever. The
    /// total deadline must end it.
    #[test]
    fn a_trickling_reply_hits_the_total_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind a drip server");
        let port = listener.local_addr().expect("its port").port();
        thread::spawn(move || {
            use std::io::Write;
            if let Ok((mut stream, _)) = listener.accept() {
                if stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000000\r\n\r\n")
                    .is_err()
                {
                    return;
                }
                for _ in 0..600 {
                    if stream.write_all(b" ").is_err() {
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
            }
        });
        let started = Instant::now();
        let error = post_within(
            &format!("127.0.0.1:{port}"),
            REQUEST_PATH,
            b"{}",
            Instant::now() + Duration::from_millis(400),
        )
        .expect_err("a trickling reply must time out");
        assert!(
            error.to_string().contains("did not finish"),
            "the timeout names the undelivered reply: {error}"
        );
        assert!(
            started.elapsed() < CLIENT_TIMEOUT,
            "the total deadline ended it, not the per-read timeout"
        );
    }

    /// The desktop's offered key, computed once and shared so every target can
    /// borrow it for as long as the call needs.
    fn desktop_public_hex() -> &'static str {
        static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        KEY.get_or_init(|| envelope::to_hex(&envelope::public_key(&DESKTOP_SECRET)))
    }

    fn facts() -> PhoneFacts<'static> {
        PhoneFacts {
            device_id: PHONE_ID,
            protocol_version: PAIRING_WIRE_VERSION,
            schema_version: crate::schema::SCHEMA_VERSION as u64,
        }
    }

    fn expires_at() -> u64 {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("the clock is after 1970")
            .as_millis() as u64;
        now + 60_000
    }

    fn started(generation: u64, offer: bool) -> (PairingListenerState, u16) {
        started_at_protocol(generation, offer, PAIRING_WIRE_VERSION)
    }

    fn started_at_protocol(
        generation: u64,
        offer: bool,
        local_protocol_version: u64,
    ) -> (PairingListenerState, u16) {
        let state = PairingListenerState::default();
        let window = PairingWindow {
            local_device_id: DESKTOP_ID.to_string(),
            local_generation: generation,
            local_protocol_version,
            local_schema_version: crate::schema::SCHEMA_VERSION as u64,
            pairing_id: PAIRING_ID.to_string(),
            offer: offer.then(|| PairingOffer {
                code: CODE.to_string(),
                expires_at: expires_at(),
            }),
            peer: None,
            last_counter: 0,
            local_counter: 0,
        };
        let info = state
            .start(
                "127.0.0.1",
                0,
                window,
                PairingIdentity::from_secret(DESKTOP_SECRET),
                None,
            )
            .expect("start the pairing listener");
        (state, info.port.expect("a bound port"))
    }

    fn target<'a>(endpoint: &'a str, code: &'a str) -> PairingTarget<'a> {
        PairingTarget {
            endpoint,
            pairing_id: PAIRING_ID,
            desktop_public_key: desktop_public_hex(),
            code,
        }
    }

    #[test]
    fn a_framed_request_and_a_sealed_hello_prove_the_pairing() {
        let (state, port) = started(1, true);
        let endpoint = format!("127.0.0.1:{port}");
        let target = target(&endpoint, CODE);
        let identity = phone_identity();

        let ack = request_pairing(&target, &facts(), &identity)
            .expect("the desktop's code must be accepted");
        assert_eq!(ack.pairing_id, PAIRING_ID);
        assert_eq!(ack.desktop_device_id, DESKTOP_ID);
        assert_eq!(ack.generation, 1);
        assert_eq!(ack.schema_version, crate::schema::SCHEMA_VERSION as u64);
        assert_eq!(ack.protocol_version, PAIRING_WIRE_VERSION);

        // The ack only staged the phone; nothing has proved key possession yet.
        let staged = state.status().expect("status");
        assert_eq!(staged.peer_device_id.as_deref(), Some(PHONE_ID));
        assert!(!staged.peer_hello_received);

        // The counter comes from the process-wide allocator, as production does
        // (`commands.rs`), so a later `exchange` in this process cannot reuse it.
        send_hello(&target, &facts(), &identity, &ack, next_hello_counter())
            .expect("the sealed hello must be accepted");
        let reported = state.status().expect("status");
        assert!(
            reported.peer_hello_received,
            "the desktop opened our hello, so the key we presented is ours"
        );
        assert_eq!(
            reported.peer_public_key.as_deref(),
            Some(envelope::to_hex(&envelope::public_key(&PHONE_SECRET)).as_str())
        );
        state.stop().expect("stop");
    }

    /// D1 Option A: the phone never sends a generation; the desktop owns the
    /// number and the ack delivers it.
    #[test]
    fn the_request_carries_no_generation() {
        let body = request_body(&target("127.0.0.1:1", CODE), &facts(), &phone_identity());
        let object = body.as_object().expect("the request is an object");
        assert!(
            !object.contains_key("generation"),
            "the request must not echo a data line (D1)"
        );
        assert_eq!(object["deviceId"], json!(PHONE_ID));
        assert_eq!(object["pairingId"], json!(PAIRING_ID));
        assert_eq!(object["code"], json!(CODE));
    }

    /// The hello's generation comes from the ack, not from anything the phone
    /// remembered — so a window on a restored line still pairs.
    #[test]
    fn the_hello_uses_the_generation_the_ack_delivered() {
        let (state, port) = started(3, true);
        let endpoint = format!("127.0.0.1:{port}");
        let target = target(&endpoint, CODE);
        let identity = phone_identity();

        let ack = request_pairing(&target, &facts(), &identity).expect("the code is accepted");
        assert_eq!(ack.generation, 3);
        send_hello(&target, &facts(), &identity, &ack, next_hello_counter())
            .expect("a hello carrying the desktop's own line is admitted");
        assert!(state.status().expect("status").peer_hello_received);
        state.stop().expect("stop");
    }

    #[test]
    fn a_wrong_code_is_refused_in_the_wires_own_words() {
        let (state, port) = started(1, true);
        let endpoint = format!("127.0.0.1:{port}");
        let target = target(&endpoint, "000000");
        let error = request_pairing(&target, &facts(), &phone_identity())
            .expect_err("the wrong code cannot pair");
        assert_eq!(error.code, "wrong-code");
        assert!(error.message.contains("attempt"), "{}", error.message);
        assert!(
            state.status().expect("status").peer_device_id.is_none(),
            "a wrong code stages nothing"
        );
        state.stop().expect("stop");
    }

    /// Protocol v2 end to end: an old (v1) phone is refused in plain words
    /// before the code is compared, so the code stays unspent and the same
    /// code pairs once the phone is on v2.
    #[test]
    fn an_old_phone_is_refused_and_the_code_stays_unspent() {
        let (state, port) = started(1, true);
        let endpoint = format!("127.0.0.1:{port}");
        let target = target(&endpoint, CODE);
        let identity = phone_identity();
        let old_facts = PhoneFacts {
            protocol_version: 1,
            ..facts()
        };
        let error = request_pairing(&target, &old_facts, &identity)
            .expect_err("a v1 phone cannot pair with a v2 desktop");
        assert_eq!(error.code, "protocol-unsupported");
        assert!(
            error.message.contains("update both"),
            "the refusal says what to do: {}",
            error.message
        );
        assert!(
            state.status().expect("status").peer_device_id.is_none(),
            "a refused old phone stages nothing"
        );
        // Code unspent: the retry on the current version succeeds.
        let ack = request_pairing(&target, &facts(), &identity)
            .expect("the same code still pairs on protocol v2");
        assert_eq!(ack.protocol_version, PAIRING_WIRE_VERSION);
        state.stop().expect("stop");
    }

    /// The mirror: an old (v1) desktop window refuses this v2 phone with
    /// the same plain words, before the code is spent.
    #[test]
    fn an_old_desktop_window_is_refused_in_plain_words() {
        let (state, port) = started_at_protocol(1, true, 1);
        let endpoint = format!("127.0.0.1:{port}");
        let error = request_pairing(&target(&endpoint, CODE), &facts(), &phone_identity())
            .expect_err("a v1 desktop cannot pair with a v2 phone");
        assert_eq!(error.code, "protocol-unsupported");
        assert!(
            error.message.contains("update both"),
            "the refusal says what to do: {}",
            error.message
        );
        assert!(
            state.status().expect("status").peer_device_id.is_none(),
            "nothing was staged by the refused pairing"
        );
        state.stop().expect("stop");
    }

    #[test]
    fn a_window_without_a_code_is_unpaired() {
        let (state, port) = started(1, false);
        let endpoint = format!("127.0.0.1:{port}");
        let error = request_pairing(&target(&endpoint, CODE), &facts(), &phone_identity())
            .expect_err("a window with no code cannot pair");
        assert_eq!(error.code, "unpaired");
        state.stop().expect("stop");
    }

    #[test]
    fn an_endpoint_that_is_not_host_port_is_refused_before_dialing() {
        for endpoint in ["http://127.0.0.1:8788/", "127.0.0.1", "desktop.local:8788"] {
            let error = request_pairing(&target(endpoint, CODE), &facts(), &phone_identity())
                .expect_err("only an IP host:port may be dialled");
            assert_eq!(error.code, "endpoint", "{endpoint}");
        }
    }

    #[test]
    fn a_reply_that_is_not_a_frame_is_refused() {
        let server = TcpListener::bind("127.0.0.1:0").expect("bind a fake desktop");
        let port = server.local_addr().expect("addr").port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = server.accept().expect("accept");
            let mut request = [0u8; 4096];
            let _ = stream.read(&mut request);
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc");
        });
        let endpoint = format!("127.0.0.1:{port}");
        let error = request_pairing(&target(&endpoint, CODE), &facts(), &phone_identity())
            .expect_err("an unframed reply is not an answer");
        assert_eq!(error.code, "malformed");
        handle.join().expect("the fake desktop finishes");
    }

    #[test]
    fn a_stopped_window_is_unreachable_not_a_hang() {
        let (state, port) = started(1, true);
        state.stop().expect("stop");
        let endpoint = format!("127.0.0.1:{port}");
        let error = request_pairing(&target(&endpoint, CODE), &facts(), &phone_identity())
            .expect_err("nothing is listening any more");
        assert_eq!(error.code, "unreachable");
    }

    /// The same vector `src/lib/sync/frame.test.ts` asserts: four big-endian
    /// length bytes, then the UTF-8 body. A change to either half fails here.
    #[test]
    fn the_frame_is_the_length_prefix_the_typescript_half_uses() {
        let text = "{\"hello\":\"world\"}";
        let framed = frame(text).expect("frame it");
        assert_eq!(&framed[..4], &[0x00, 0x00, 0x00, 0x11]);
        assert_eq!(framed.len(), 4 + 17);
        assert_eq!(decode_frame(&framed).expect("decode it"), text);
        assert!(decode_frame(&framed[..framed.len() - 1]).is_err());
        assert!(decode_frame(b"\x00\x00\x00\x01\xff").is_err());
    }

    // -----------------------------------------------------------------------
    // The §8.4 pull, over a real window and real crypto.
    // -----------------------------------------------------------------------

    /// A desktop window that can serve a snapshot: a live code to pair with,
    /// and a source that reads `rows` notes.
    fn serving(rows: usize) -> (PairingListenerState, u16) {
        let state = PairingListenerState::default();
        let window = PairingWindow {
            local_device_id: DESKTOP_ID.to_string(),
            local_generation: 1,
            local_protocol_version: PAIRING_WIRE_VERSION,
            local_schema_version: crate::schema::SCHEMA_VERSION as u64,
            pairing_id: PAIRING_ID.to_string(),
            offer: Some(PairingOffer {
                code: CODE.to_string(),
                expires_at: expires_at(),
            }),
            peer: None,
            last_counter: 0,
            local_counter: 0,
        };
        let source: SnapshotSource = std::sync::Arc::new(move || Ok(snapshot_of(rows)));
        let info = state
            .start(
                "127.0.0.1",
                0,
                window,
                PairingIdentity::from_secret(DESKTOP_SECRET),
                Some(source),
            )
            .expect("start the pairing listener");
        (state, info.port.expect("a bound port"))
    }

    fn snapshot_of(rows: usize) -> Snapshot {
        Snapshot {
            rows: (0..rows)
                .map(|index| SnapshotRow {
                    table: "notes".to_string(),
                    uid: format!("11111111-1111-4111-8111-{index:012}"),
                    stamp: Stamp {
                        counter: 1,
                        device_id: DESKTOP_ID.to_string(),
                        op_id: format!("op-{index}"),
                    },
                    fields: serde_json::Map::from_iter([(
                        "title".to_string(),
                        json!(format!("pull note {index}")),
                    )]),
                })
                .collect(),
            tombstones: Vec::new(),
            vault_meta: None,
        }
    }

    fn pulling<'a>(endpoint: &'a str) -> SnapshotPull<'a> {
        SnapshotPull {
            endpoint,
            pairing_id: PAIRING_ID,
            desktop_public_key: desktop_public_hex(),
            desktop_device_id: DESKTOP_ID,
            generation: 1,
        }
    }

    /// Pair and prove possession, exactly as the app does before a pull: the
    /// snapshot route admits only a peer that already opened a hello.
    fn paired(endpoint: &str) -> PairingIdentity {
        let target = target(endpoint, CODE);
        let identity = phone_identity();
        let ack = request_pairing(&target, &facts(), &identity).expect("the code is accepted");
        // `next_hello_counter()`, not a literal: `exchange` takes its counter
        // from the same allocator, and a hardcoded 1 here made a snapshot-pull
        // request carry 1 as well whenever this helper ran first in the
        // process — which the desktop rightly refused as a replay (§7.2).
        send_hello(&target, &facts(), &identity, &ack, next_hello_counter())
            .expect("the hello is accepted");
        identity
    }

    #[test]
    fn a_pull_walks_every_batch_and_adopts_the_whole_snapshot() {
        let (state, port) = serving(3);
        let endpoint = format!("127.0.0.1:{port}");
        let identity = paired(&endpoint);
        let pull = pulling(&endpoint);
        let counters = ReplyCounter::default();

        let mut rows = 0u64;
        let mut batch = 0u64;
        let mut total = 1u64;
        while batch < total {
            let reply = request_snapshot(&pull, &facts(), &identity, &counters, batch)
                .expect("every batch the phone asks for is served");
            rows += reply["ops"].as_array().expect("ops").len() as u64;
            total = reply["total"].as_u64().expect("a total");
            acknowledge_batch(&pull, &facts(), &identity, &counters, batch).expect("applied");
            batch += 1;
        }
        assert_eq!(rows, 3, "every row arrived exactly once");
        assert_eq!(total, 1, "three small rows are one batch");
        assert!(
            counters.last(PAIRING_ID) > 0,
            "every sealed reply advanced the replay guard"
        );
        acknowledge_snapshot(&pull, &facts(), &identity, &counters, rows, 0)
            .expect("the whole snapshot was adopted");
        state.stop().expect("stop");
    }

    /// §8.4 is one stream in order: a batch that was never served cannot be
    /// acknowledged, so a second, jumping pull cannot close the first one.
    #[test]
    fn a_batch_that_was_never_served_cannot_be_acknowledged() {
        let (state, port) = serving(250);
        let endpoint = format!("127.0.0.1:{port}");
        let identity = paired(&endpoint);
        let pull = pulling(&endpoint);
        let counters = ReplyCounter::default();

        let reply = request_snapshot(&pull, &facts(), &identity, &counters, 0).expect("batch 0");
        assert!(reply["total"].as_u64().unwrap_or(0) > 1);
        let error = acknowledge_batch(&pull, &facts(), &identity, &counters, 1)
            .expect_err("batch 1 was never served");
        assert_eq!(error.code, "malformed");
        assert!(error.message.contains("never served"), "{}", error.message);
        state.stop().expect("stop");
    }

    #[test]
    fn an_adoption_that_skipped_a_batch_is_refused() {
        let (state, port) = serving(250);
        let endpoint = format!("127.0.0.1:{port}");
        let identity = paired(&endpoint);
        let pull = pulling(&endpoint);
        let counters = ReplyCounter::default();

        let reply = request_snapshot(&pull, &facts(), &identity, &counters, 0).expect("batch 0");
        let total = reply["total"].as_u64().expect("a total");
        assert!(total > 1, "250 rows are more than one batch (§8.3)");
        acknowledge_batch(&pull, &facts(), &identity, &counters, 0).expect("applied");
        let error = acknowledge_snapshot(&pull, &facts(), &identity, &counters, 250, 0)
            .expect_err("the whole is not the last batch");
        assert_eq!(error.code, "malformed");
        assert!(error.message.contains("acknowledged"), "{}", error.message);
        state.stop().expect("stop");
    }

    #[test]
    fn a_closed_window_refuses_the_pull_instead_of_hanging() {
        let (state, port) = serving(3);
        state.stop().expect("stop");
        let endpoint = format!("127.0.0.1:{port}");
        let error = request_snapshot(
            &pulling(&endpoint),
            &facts(),
            &phone_identity(),
            &ReplyCounter::default(),
            0,
        )
        .expect_err("nothing is listening any more");
        assert_eq!(error.code, "unreachable");
    }

    /// §7.2 on the phone's side: a counter that does not advance is a replay,
    /// an absurd jump is refused, and a window restart no longer retires the
    /// floor (Session 3: replay protection must not reset on every transfer).
    #[test]
    fn a_counter_that_does_not_advance_is_a_replay() {
        let counters = ReplyCounter::default();
        assert_eq!(counters.last(PAIRING_ID), 0);
        assert_eq!(counters.accept(PAIRING_ID, 4), AcceptOutcome::Accepted);
        assert_eq!(
            counters.accept(PAIRING_ID, 4),
            AcceptOutcome::Replay,
            "the same counter twice"
        );
        assert_eq!(
            counters.accept(PAIRING_ID, 3),
            AcceptOutcome::Replay,
            "an older counter"
        );
        assert_eq!(counters.accept(PAIRING_ID, 5), AcceptOutcome::Accepted);
        assert_eq!(counters.last(PAIRING_ID), 5);
        assert_eq!(
            counters.accept(PAIRING_ID, 5 + crate::pairing_counter::MAX_COUNTER_JUMP + 1),
            AcceptOutcome::Replay,
            "a jump past the sanity cap is refused"
        );
        assert_eq!(
            counters.accept(PAIRING_ID, 6),
            AcceptOutcome::Accepted,
            "the floor survives what used to be a window restart"
        );
        assert_eq!(counters.last(PAIRING_ID), 6);
        assert_eq!(counters.accept(PAIRING_ID, 1), AcceptOutcome::Replay);
    }

    /// Failure injection: a floor saver that fails must refuse the envelope
    /// WITHOUT recording it — log-and-accept would re-open replay after a
    /// restart. Once the saver recovers, the same counter is still
    /// acceptable (the refusal consumed nothing), and only then does it
    /// become the floor a replay is measured against.
    #[test]
    fn a_floor_that_cannot_be_persisted_refuses_the_envelope() {
        use std::sync::atomic::AtomicBool;
        let failing = std::sync::Arc::new(AtomicBool::new(true));
        let saved = std::sync::Arc::new(Mutex::new(Vec::<u64>::new()));
        let counters = ReplyCounter::with_hooks(
            std::sync::Arc::new(|_| crate::pairing_counter::FloorRead::Absent),
            std::sync::Arc::new({
                let failing = failing.clone();
                let saved = saved.clone();
                move |_pairing_id: &str, floor: u64| {
                    if failing.load(Ordering::SeqCst) {
                        Err("disk full".to_string())
                    } else {
                        saved.lock().unwrap().push(floor);
                        Ok(())
                    }
                }
            }),
        );
        assert_eq!(
            counters.accept(PAIRING_ID, 4),
            AcceptOutcome::PersistFailed,
            "an unpersistable floor refuses the envelope"
        );
        assert_eq!(
            counters.last(PAIRING_ID),
            0,
            "nothing was recorded in memory either"
        );
        assert!(saved.lock().unwrap().is_empty(), "nothing was persisted");

        failing.store(false, Ordering::SeqCst);
        assert_eq!(
            counters.accept(PAIRING_ID, 4),
            AcceptOutcome::Accepted,
            "the retry lands once storage recovers"
        );
        assert_eq!(counters.last(PAIRING_ID), 4);
        assert_eq!(*saved.lock().unwrap(), vec![4]);
        assert_eq!(
            counters.accept(PAIRING_ID, 4),
            AcceptOutcome::Replay,
            "and now the same counter is a replay"
        );
    }

    // -----------------------------------------------------------------------
    // The §9.1 upload, over a real window and real crypto.
    // -----------------------------------------------------------------------

    fn upload_op(uid: &str) -> JsonValue {
        json!({
            "table": "notes",
            "uid": uid,
            "stamp": { "counter": 3, "deviceId": PHONE_ID, "opId": "op-1" },
            "fields": { "text": "a note the phone made offline" },
        })
    }

    #[test]
    fn an_upload_walks_its_batches_and_reads_the_verdict() {
        let (state, port) = serving(0);
        let endpoint = format!("127.0.0.1:{port}");
        let identity = paired(&endpoint);
        let pull = pulling(&endpoint);
        let counters = ReplyCounter::default();
        let ops = [
            upload_op("11111111-1111-4111-8111-111111111111"),
            upload_op("22222222-2222-4222-8222-222222222222"),
        ];

        send_upload_batch(&pull, &facts(), &identity, &counters, 0, 2, &ops[..1])
            .expect("batch 0 stages");
        send_upload_batch(&pull, &facts(), &identity, &counters, 1, 2, &ops[1..])
            .expect("batch 1 stages");
        send_upload_commit(&pull, &facts(), &identity, &counters).expect("the commit lands");

        // The verdict is pending until the panel's apply reports.
        let verdict =
            poll_upload_status(&pull, &facts(), &identity, &counters).expect("a sealed verdict");
        assert_eq!(verdict["state"], json!("pending"));

        let (pairing_id, staged) = state.take_upload().expect("the panel takes it");
        assert_eq!(pairing_id, PAIRING_ID);
        assert_eq!(staged.len(), 2);
        state.set_upload_outcome(crate::pairing_listener::UploadOutcome::Applied {
            inserted: 2,
            already_known: 0,
        });

        let verdict =
            poll_upload_status(&pull, &facts(), &identity, &counters).expect("a sealed verdict");
        assert_eq!(verdict["state"], json!("uploaded"));
        assert_eq!(verdict["inserted"], json!(2));
        assert_eq!(verdict["alreadyKnown"], json!(0));
        state.stop().expect("stop");
    }

    // -----------------------------------------------------------------------
    // §6's exchange, over the same real window.
    // -----------------------------------------------------------------------

    /// A desktop window that also serves `ops` of its own operation stream.
    fn serving_with_sync(ops: Vec<JsonValue>) -> (PairingListenerState, u16) {
        serving_with_sync_from(ops, 0)
    }

    /// A desktop window whose outbound counter starts at `local_counter`, as
    /// `pairing_open` seeds it from `pairing_counter.local` (Session 3).
    fn serving_with_sync_from(
        ops: Vec<JsonValue>,
        local_counter: u64,
    ) -> (PairingListenerState, u16) {
        let state = PairingListenerState::default();
        let window = PairingWindow {
            local_device_id: DESKTOP_ID.to_string(),
            local_generation: 1,
            local_protocol_version: PAIRING_WIRE_VERSION,
            local_schema_version: crate::schema::SCHEMA_VERSION as u64,
            pairing_id: PAIRING_ID.to_string(),
            offer: Some(PairingOffer {
                code: CODE.to_string(),
                expires_at: expires_at(),
            }),
            peer: None,
            last_counter: 0,
            local_counter,
        };
        let source: crate::pairing_listener::SyncSource = std::sync::Arc::new(move |after_seq| {
            Ok(ops
                .iter()
                .filter(|op| op.get("seq").and_then(JsonValue::as_u64).unwrap_or(0) > after_seq)
                .cloned()
                .collect())
        });
        state.set_sync_source(source);
        let info = state
            .start(
                "127.0.0.1",
                0,
                window,
                PairingIdentity::from_secret(DESKTOP_SECRET),
                None,
            )
            .expect("start the pairing listener");
        (state, info.port.expect("a bound port"))
    }

    fn sync_op(seq: u64) -> JsonValue {
        json!({
            "device_id": PHONE_ID,
            "seq": seq,
            "op_id": format!("op-{seq}"),
            "entity_table": "notes",
            "entity_uid": format!("11111111-1111-4111-8111-{seq:012}"),
            "op": "create",
            "base_counter": 0,
            "counter": seq,
            "field_stamps": "{}",
            "payload": "{}",
        })
    }

    #[test]
    fn a_sync_exchange_pushes_pulls_and_reads_its_verdict() {
        let (state, port) = serving_with_sync(vec![sync_op(3), sync_op(4)]);
        let endpoint = format!("127.0.0.1:{port}");
        let identity = paired(&endpoint);
        let pull = pulling(&endpoint);
        let counters = ReplyCounter::default();

        send_sync_push(&pull, &facts(), &identity, &counters, 0, 1, &[sync_op(1)])
            .expect("batch 0 stages");
        send_sync_commit(&pull, &facts(), &identity, &counters).expect("the commit lands");

        // The verdict is pending until the panel's engine reports, and the
        // panel takes the push once.
        let verdict =
            poll_sync_status(&pull, &facts(), &identity, &counters).expect("a sealed verdict");
        assert_eq!(verdict["state"], json!("pending"));
        let staged = state.take_sync_push().expect("the panel takes the push");
        assert_eq!(staged.len(), 1);
        assert_eq!(staged[0]["seq"], json!(1));
        state.set_sync_outcome(crate::pairing_listener::SyncOutcome::Applied { through_seq: 1 });
        let verdict =
            poll_sync_status(&pull, &facts(), &identity, &counters).expect("a sealed verdict");
        assert_eq!(verdict["state"], json!("applied"));
        assert_eq!(verdict["throughSeq"], json!(1));

        // The pull serves only what the phone says it does not have, sealed.
        let batch =
            pull_sync_ops(&pull, &facts(), &identity, &counters, 0, 3).expect("a sealed batch");
        assert_eq!(batch["kind"], json!("sync-ops"));
        let ops = batch["ops"].as_array().expect("ops");
        assert_eq!(
            ops.len(),
            1,
            "everything through seq 3 is already on the phone"
        );
        assert_eq!(ops[0]["seq"], json!(4));

        send_sync_applied(&pull, &facts(), &identity, &counters, 4).expect("recorded");
        let info = state.status().expect("status");
        assert_eq!(info.sync_applied, Some(4));
        assert_eq!(info.sync_state.as_deref(), Some("applied"));
        state.stop().expect("stop");
    }

    /// A session with nothing to push never sends a push batch 0. A fresh
    /// desktop window seeds its outbound counter from `pairing_counter.local`
    /// (Session 3), so the phone's ReplyCounter — which no longer retires its
    /// floor on restart — accepts the next sealed reply. Starting the second
    /// window at 0 would be refused, which is the replay protection it keeps.
    #[test]
    fn a_pull_only_session_survives_a_window_restart() {
        let (state, port) = serving_with_sync(vec![sync_op(1)]);
        let endpoint = format!("127.0.0.1:{port}");
        let identity = paired(&endpoint);
        let pull = pulling(&endpoint);
        let counters = ReplyCounter::default();

        let batch =
            pull_sync_ops(&pull, &facts(), &identity, &counters, 0, 0).expect("a sealed batch");
        assert_eq!(batch["kind"], json!("sync-ops"));
        let floor = counters.last(PAIRING_ID);
        assert!(floor > 0, "the first window's replies advanced the counter");
        state.stop().expect("stop");

        // A fresh desktop window seeded from its persisted outbound floor,
        // the same phone process: the pull-only session must still land.
        let (state, port) = serving_with_sync_from(vec![sync_op(2)], floor);
        let endpoint = format!("127.0.0.1:{port}");
        let identity = paired(&endpoint);
        let pull = pulling(&endpoint);
        let batch = pull_sync_ops(&pull, &facts(), &identity, &counters, 0, 1)
            .expect("a pull-only session against a fresh window");
        assert_eq!(batch["kind"], json!("sync-ops"));
        let ops = batch["ops"].as_array().expect("ops");
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0]["seq"], json!(2));
        state.stop().expect("stop");
    }

    #[test]
    fn an_upload_before_pairing_is_refused_in_the_desktops_words() {
        let (state, port) = started(1, true);
        let endpoint = format!("127.0.0.1:{port}");
        let pull = pulling(&endpoint);
        let counters = ReplyCounter::default();
        let error = send_upload_batch(
            &pull,
            &facts(),
            &phone_identity(),
            &counters,
            0,
            1,
            &[upload_op("11111111-1111-4111-8111-111111111111")],
        )
        .expect_err("no pin, no upload");
        assert_eq!(error.code, "unpaired");
        state.stop().expect("stop");
    }
}
