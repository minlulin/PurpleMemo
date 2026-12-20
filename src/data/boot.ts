// The composition root the APP SHELL needs (audit M7: startup bytes).
//
// `app.ts` builds every repository the pages use, and the shell imported that
// one module — so a launch parsed and initialised the notes, budget, business,
// gallery, backup and sync modules before the lock screen appeared. Only the
// shell's own repos and the boot handshake live here; the page repos stay in
// `app.ts`, which the page chunks load when a page opens.
//
// Nothing here may import `app.ts`: this module is the bottom of the data
// layer, and `app.ts` imports IT.

import { isAndroidPlatform } from "../lib/android-reminders.ts";
import { createHabitsRepo } from "../lib/habits.ts";
import { createHealthRepo } from "../lib/health.ts";
import type { Locale } from "../lib/i18n.ts";
import { createInboxRepo } from "../lib/inbox.ts";
import { createSettingsRepo } from "../lib/settings.ts";
import {
  type DurableOutcome,
  ensurePairedPhoneReachable,
} from "../lib/sync/durablePairing.ts";
import { forgetPairingStatements } from "../lib/sync/forget.ts";
import { createPairingRepo } from "../lib/sync/pairingPanel.ts";
import type { Origin } from "../lib/sync/protocol.ts";
import { readOwnDeviceId } from "../lib/sync/reminderDelivery.ts";
import { readPeers } from "../lib/sync/store.ts";
import { createTasksRepo } from "../lib/tasks.ts";
import { createTrashRepo } from "../lib/trash.ts";
import { createVaultRepo } from "../lib/vault.ts";
import { createWaterRepo } from "../lib/water.ts";
import { type BootStatus, createTauriDriver } from "./driver.ts";

export const driver = createTauriDriver();

/**
 * Tell Rust the interface language (D7).
 *
 * The tray menu and the boot-failure dialogs are built before this renderer can
 * answer — and the dialogs run exactly when the database could not be opened —
 * so they read the language from a marker this publishes.
 *
 * Best effort: the UI has already switched, and a failed write costs only a
 * restart in the previous language, which the next boot corrects.
 */
export function publishUiLocale(locale: Locale): void {
  void driver.uiLocaleSet?.(locale)?.catch(() => undefined);
}

/**
 * Where Rust's boot stands (F13).
 *
 * A driver without the call, or a failed query, answers `"ready"`: the wait
 * below then does not block and the shell behaves exactly as it did before
 * the handshake existed — the safe direction, since a phantom wait would be
 * worse than the race it replaces.
 */
export async function readBootStatus(): Promise<BootStatus> {
  try {
    return (
      (await driver.bootStatus?.()) ?? {
        state: "ready",
        error: null,
        keyLost: false,
      }
    );
  } catch {
    return { state: "ready", error: null, keyLost: false };
  }
}

/** How long the shell's first read waits for boot to settle (F13). */
export const BOOT_WAIT_TIMEOUT_MS = 15_000;
const BOOT_WAIT_POLL_MS = 150;

/**
 * Wait until Rust's boot leaves `"pending"` (F13), or the budget runs out.
 *
 * The WebView can be live and issuing reads half a second before the
 * database key is even unwrapped (the Keystore call alone took 244 ms in
 * the captured launch), and a read issued in that window fails with "state
 * not managed" — which the error screen then latched for the whole
 * session. Waiting for the recorded phase turns that race into a
 * handshake. A budget expiry returns the still-pending status and the
 * caller proceeds to its ordinary read, whose failure path is unchanged.
 */
export async function waitForBoot(
  timeoutMs: number = BOOT_WAIT_TIMEOUT_MS,
): Promise<BootStatus> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await readBootStatus();
    if (status.state !== "pending") return status;
    if (Date.now() >= deadline) return status;
    await new Promise((resolve) => setTimeout(resolve, BOOT_WAIT_POLL_MS));
  }
}

/**
 * Ask Rust to run boot again (F13): the retry the boot-failure dialog's
 * Retry button runs, invoked from the renderer's error screen on the phone
 * where that dialog is not the surface the user gets. Boot re-runs on its
 * own thread; the caller polls its settings read until the database answers
 * (a successful boot also reloads the window, which restarts the shell).
 */
export async function retryBoot(): Promise<void> {
  await driver.bootRetry?.();
}

/**
 * This installation's own side of a pairing (§2.3): the APK is the phone, and
 * both desktop builds are the desktop.
 *
 * Resolved ONCE, here, where the repositories are built — no library guesses
 * it. The Trash needs it because a restore records a create op, and a create
 * is only recordable from an origin §2.3 allows to write that table.
 */
export const DEVICE_ORIGIN: Origin = isAndroidPlatform() ? "mobile" : "desktop";

export const trashRepo = createTrashRepo(driver, DEVICE_ORIGIN);
export const inboxRepo = createInboxRepo(driver);
export const habitsRepo = createHabitsRepo(driver);
export const waterRepo = createWaterRepo(driver);
/** The health module's one repo: the check-in, the health entries, the
 *  medicine list and the dose log (Batch 5, schema v24). */
export const healthRepo = createHealthRepo(driver);
export const tasksRepo = createTasksRepo(driver, trashRepo);
export const settingsRepo = createSettingsRepo(driver);
/**
 * The vault records its mutations only on the desktop (§2.3, §12.3): `origin`
 * is the same one the Trash resolves, so a phone holding this repo writes its
 * own rows and records no operation a peer would refuse.
 */
export const vaultRepo = createVaultRepo(driver, DEVICE_ORIGIN);
/**
 * The pairing panel's repo: the real listener plus the store's own pin
 * statements, over the one driver. The panel never touches IPC itself.
 */
export const pairingRepo = createPairingRepo(driver, {
  // Durable pairing: when the offer window closes itself (the code
  // expired), the resting state is the pinned-only window — the
  // remembered phone must not go dark until the next unlock.
  onWindowClosed: () => {
    void ensurePairedPhoneReachableNow().catch(() => undefined);
  },
});

/**
 * Durable pairing: open (or re-open) the pinned-only window for the pinned
 * phone, when the reachability toggle says the phone may stay connected.
 * Best-effort for the caller's purposes — the outcome says what happened,
 * and an unreachable phone is a retry away, not an app error.
 */
export function ensurePairedPhoneReachableNow(): Promise<DurableOutcome> {
  return (
    settingsRepo
      .getPairedPhoneReachable()
      // A read that fails is not an absent row: a missing row is the durable
      // default (ON), a failed read is a value we never saw — and guessing ON
      // from it would bind a port nobody could confirm was asked for.
      .catch(() => false)
      .then((toggle) =>
        ensurePairedPhoneReachable(
          {
            pairingOpen: (input) => driver.pairingOpen(input),
            pairingStatus: () => driver.pairingStatus(),
            peers: () => readPeers(driver),
            batch: (statements) => driver.batch(statements),
          },
          toggle,
          isAndroidPlatform(),
        ),
      )
      .then((outcome) => {
        // The Settings row reads this back: "ON" over a dead port must be
        // visible as such, not swallowed by the fire-and-forget call sites.
        lastDurableOutcome = outcome;
        return outcome;
      })
  );
}

let lastDurableOutcome: DurableOutcome | null = null;

/** The last reachability attempt's outcome, for the Settings status line. */
export function lastPairedPhoneOutcome(): DurableOutcome | null {
  return lastDurableOutcome;
}

/**
 * Durable pairing: whether the reachability toggle currently says the paired
 * phone may stay connected. Read fresh everywhere it gates a listener
 * decision (lock, background, close), so flipping the toggle in Settings
 * applies at the very next one of those — no restart, no cache.
 */
export function pairedPhoneReachabilityEnabled(): Promise<boolean> {
  // Fail dark: an unreadable row is OFF (audit R7), and a read that fails is
  // still an unreadable row from here.
  return settingsRepo.getPairedPhoneReachable().catch(() => false);
}

/**
 * Durable pairing: forget a pinned peer entirely — the `sync_peers` row and
 * every device-local §7.2 floor row, in one batch. The caller is expected to
 * republish the decision surface it needs (close the listener, discard the
 * phone's pending outbox, refresh its lists) after this resolves.
 */
export function forgetPinnedPeer(
  deviceId: string,
  pairingId: string | null,
): Promise<void> {
  return driver.batch(forgetPairingStatements(deviceId, pairingId));
}

/**
 * This device's own id from `sync_state` — what §13.1's delivery rule compares
 * a reminder's creator against. Bound here so no component holds the driver.
 */
export function localDeviceId(): Promise<string> {
  return readOwnDeviceId(driver);
}
