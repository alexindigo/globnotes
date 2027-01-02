// SPDX-License-Identifier: LGPL-3.0-only
import { connectionLifetime } from "./connectionLifetime.js";

// How api.js reports a request that got no reply: no connection, dropped, timed out.
// The browser says no more about the code of a page (router.js).
export const PAGE_CODE_LOST = "PAGE_CODE_LOST";
const NO_REPLY = new Set(["ERR_NETWORK", "ECONNABORTED", "ETIMEDOUT", PAGE_CODE_LOST]);
const isPassingStatus = status => status === 408 || status === 429 || status >= 500;

/** Whether the same read may succeed later: no reply, 408, 429 or 5xx. Another
 * refusal, a cancelled or retired request and an error of our own are final. */
export function isPassingReadFailure(error) {
  const status = error?.response?.status;
  return status ? isPassingStatus(status) : NO_REPLY.has(error?.code);
}

/** Failed snapshot reads own their retry; unchanged metadata is not a retry
 * clock. No writes, review acceptance or draft decisions happen here.
 * `repeatUnknown` also repeats an error without a server status. */
export function createReadRetry(refresh, { lifetime = connectionLifetime, repeatUnknown = false,
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id) } = {}) {
  let active = lifetime.state().active, timer = null, wanted = false, attempts = 0, delay = 0, disposed = false;
  const pause = () => { clearTimer(timer); timer = null; };
  function arm() {
    if (disposed || !active || !wanted || timer !== null) return;
    timer = setTimer(() => { timer = null; wanted = false; refresh(); }, delay);
  }
  const stop = lifetime.subscribe(next => { active = next; if (next) arm(); else pause(); });
  function begin() { pause(); wanted = false; }
  function reset() { begin(); attempts = 0; }
  return {
    begin, reset,
    /** True when another try is coming, now or once the page is shown again. */
    failed(error) {
      // Rejected authority/identity is not repaired by repeating a read.
      const passing = isPassingReadFailure(error) || repeatUnknown && !error?.response?.status;
      if (disposed || !passing) return false;
      delay = Math.min(30_000, 500 * 2 ** Math.min(attempts++, 6));
      wanted = true; arm();
      return true;
    },
    dispose() { disposed = true; reset(); stop(); },
  };
}
