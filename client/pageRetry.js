// SPDX-License-Identifier: LGPL-3.0-only
import { createReadRetry } from "./readRetry.js";

/** Opens the wanted page again while the full-page message shows
 * (docs/vaults.md, "When a page can't be opened"). It knows one address. Each
 * try is an ordinary navigation to it, so every guard runs and every check is
 * asked anew; the router or the session reports how it ended. Which refusals
 * are worth another try is decided by readRetry.js alone. */
export function createPageRetry({ open, startAddress, gaveUp, lifetime }) {
  let wanted = null, reported = true;
  const retry = createReadRetry(async () => {
    reported = false;
    await open(wanted);
    // Refused without a reason, so nothing is coming any more.
    if (!reported) gaveUp();
  }, { lifetime });
  function end() { reported = true; wanted = null; retry.reset(); }
  return Object.freeze({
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
