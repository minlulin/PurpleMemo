// Keeps the browser chrome in step with the in-app theme: the theme-color meta
// tags, and on Android the status and navigation bar icon colour. Both would
// otherwise follow the phone's system light/dark setting and disagree with a
// stored theme (light, dark, oled or ember) that differs from it.

import { invoke } from "@tauri-apps/api/core";
import { isAndroidPlatform } from "./android-reminders.ts";
import type { Theme } from "./settings.ts";

/**
 * Point the theme-color meta tags and the Android system bars at `theme`.
 *
 * Call this after `document.documentElement.dataset.theme` is set: the surface
 * colour is read from the applied CSS tokens, so it always matches the theme
 * on screen (including oled's true black and ember's dark base). The native
 * call is best-effort; a failure leaves the platform default contrast in place.
 */
export function applyThemeChrome(theme: Theme): void {
  const surface = getComputedStyle(document.documentElement)
    .getPropertyValue("--color-surface")
    .trim();
  if (surface !== "") {
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      meta.setAttribute("content", surface);
    }
  }
  if (!isAndroidPlatform()) return;
  // Only `light` is a light theme: dark, oled and ember all draw light text on
  // dark surfaces, so their system bar icons stay light.
  void invoke("system_bars_set_dark", { dark: theme !== "light" }).catch(
    () => undefined,
  );
}
