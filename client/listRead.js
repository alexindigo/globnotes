// SPDX-License-Identifier: LGPL-3.0-only
import { ref } from "vue";
import { createReadRetry } from "./readRetry.js";

/** Whether one list is loaded, and the repeats of a read whose reply was lost.
 * `load(isCurrent)` makes one try: it reads, and shows the answer if that read
 * is still current. `status` is what the list may say about itself:
 *
 * - `loading`: no answer yet
 * - `ready`: answered, possibly with nothing in it; stays so while a later
 *   read is repeated
 * - `retrying`: no answer yet, another try is coming
 * - `failed`: refused, no other try is coming
 *
 * Only an outcome changes it, never the start of a try, so nothing flashes.
 * With `keepsAnswer` a refused refresh leaves an answered list `ready`. */
export function createListRead({ load, failed = () => {}, status = ref("loading"), keepsAnswer = true, lifetime }) {
  // The latest start and its repeated tries. A newer start replaces it.
  let series = null;
  const retry = createReadRetry(() => { if (series) void attempt(series); }, { lifetime });

  async function attempt(own) {
    const isCurrent = () => series === own && own.current();
    if (!isCurrent()) return false;
    try { await load(isCurrent); }
    catch (error) {
      if (isCurrent()) loadFailed(error);
      return false;
    }
    if (!isCurrent()) return false;
    retry.reset();
    status.value = "ready";
    return true;
  }

  function loadFailed(error) {
    const again = retry.failed(error);
    if (status.value !== "ready" || !again && !keepsAnswer) status.value = again ? "retrying" : "failed";
    if (!again) failed(error);
  }

  function stop() { series = null; retry.reset(); }

  return Object.freeze({
    status,
    /** Settles with the first try: whether it was answered and shown. */
    start(current = () => true) {
      retry.reset();
      series = { current };
      return attempt(series);
    },
    /** Another session, vault or query: what was known says nothing about it. */
    clear() { stop(); status.value = "loading"; },
    stop,
    dispose() { stop(); retry.dispose(); },
  });
}
