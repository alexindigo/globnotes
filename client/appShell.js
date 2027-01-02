// SPDX-License-Identifier: LGPL-3.0-only

/** Decides what the app shell shows: the app, or a full-page message instead of
 * it (docs/vaults.md, "When a page can't be opened"). Everything the user has
 * open lives in the app, so once a page is shown only an explicit logout may
 * still replace it: nothing of the vault may stay on screen after that.
 *
 * `starting` lasts until the first page is admitted. The app is mounted before
 * that, as soon as the session is known, but has nothing to lose yet.
 * `waiting` and `failed` are the message, with and without another try coming.
 * An admitted page ends each of them. */
export function createAppShell({ loaded = () => {}, failed = () => {}, hasUnsavedWork = () => false } = {}) {
  let state = "starting", onScreen = false, signedOut = null;
  const showsMessage = () => state === "waiting" || state === "failed";
  function mounted() {
    if (showsMessage() || onScreen) return;
    onScreen = true;
    loaded();
  }
  function replaceable() {
    return state !== "shown" || signedOut?.() === true && !hasUnsavedWork();
  }
  return Object.freeze({
    state: () => state,
    mounted,
    /** A page was admitted and is the one on screen. */
    opened() {
      state = "shown"; signedOut = null;
      mounted();
    },
    /** `current` says whether that logout is still the latest word. */
    loggedOut(current) { signedOut = current; },
    /** A page can't be opened. `again` is asked only if the message shows, and
     * answers whether another try is coming. Answers whether it shows. */
    unavailable(again = () => false) {
      if (!replaceable()) return false;
      const next = again() ? "waiting" : "failed";
      onScreen = false;
      if (next !== state) { state = next; failed(state); }
      return true;
    },
  });
}
