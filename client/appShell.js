// SPDX-License-Identifier: LGPL-3.0-only

/** Decides what the app shell shows: the app, or a full-page message instead of
 * it (docs/vaults.md, "When a page can't be opened"). Everything the user has
 * open lives in the app, so once a page is shown only an explicit logout may
 * still replace it: nothing of the vault may stay on screen after that.
 *
 * `starting` lasts until the first page is admitted. The app is mounted before
 * that, as soon as the session is known, but has nothing to lose yet. */
export function createAppShell({ loaded = () => {}, failed = () => {}, hasUnsavedWork = () => false } = {}) {
  let state = "starting", onScreen = false, signedOut = null;
  function mounted() {
    if (state === "failed" || onScreen) return;
    onScreen = true;
    loaded();
  }
  return Object.freeze({
    state: () => state,
    mounted,
    /** A page was admitted and is the one on screen. */
    opened() {
      if (state === "failed") return;
      state = "shown"; signedOut = null;
      mounted();
    },
    /** `current` says whether that logout is still the latest word. */
    loggedOut(current) { signedOut = current; },
    /** A page can't be opened. Answers whether the full-page message shows. */
    unavailable() {
      if (state === "starting" || state === "shown" && signedOut?.() && !hasUnsavedWork()) {
        state = "failed";
        failed();
      }
      return state === "failed";
    },
  });
}
