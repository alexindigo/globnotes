// SPDX-License-Identifier: LGPL-3.0-only

/** A pause in typing this long writes the draft. */
const PAUSE_MS = 1000;
/** Without a pause, the first unwritten change waits no longer than this. */
const LATEST_MS = 5000;

/** When the draft of the text being typed is written. */
export function createDraftSchedule(write) {
  let pause = null, latest = null;
  function cancel() {
    clearTimeout(pause); clearTimeout(latest);
    pause = latest = null;
  }
  function due() { cancel(); write(); }
  return { cancel,
    changed() {
      clearTimeout(pause);
      pause = setTimeout(due, PAUSE_MS);
      latest ??= setTimeout(due, LATEST_MS);
    } };
}
