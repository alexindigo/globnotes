// SPDX-License-Identifier: LGPL-3.0-only
import { createReadRetry } from "./readRetry.js";

/** Opens the wanted page again while the full-page message shows
 * (docs/vaults.md, "When a page can't be opened"). It knows one address. Each
 * try is an ordinary navigation to it, so every guard runs and every check is
 * asked anew. Which refusals are worth another try is decided by readRetry.js
 * alone.
 *
 * The router tells when a navigation starts and ends, whoever began it. The
 * latest one is what the user waits for: while it runs no try begins, and if it
 * ends without a word nothing is coming any more. */
export function createPageRetry({ open, startAddress, gaveUp, lifetime }) {
  let wanted = null, latest = null, reported = true;
  const retry = createReadRetry(() => open(wanted), { lifetime });
  function end() { wanted = null; reported = true; retry.reset(); }
  return Object.freeze({
    started(to) { latest = to; reported = false; retry.begin(); },
    ended(to) { if (to === latest && !reported && wanted !== null) { end(); gaveUp(); } },
    /** Answers whether another try is coming. Without an `address` the router
     * refused nothing yet: it is the page of the last report, or the one the
     * app was started with. */
    refused(error, address) {
      reported = true;
      wanted = address ?? wanted ?? startAddress();
      const again = retry.failed(error);
      if (!again) retry.reset();
      return again;
    },
    opened: end,
    dispose() { end(); retry.dispose(); },
  });
}
