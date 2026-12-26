// SPDX-License-Identifier: LGPL-3.0-only
import { watch } from "vue";

/** Resolves true as soon as `condition` holds, or false at the deadline. */
export async function whenTrue(condition, timeoutMs) {
  if (condition()) return true;
  let stop, timer;
  try {
    return await new Promise(resolve => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      stop = watch(condition, holds => { if (holds) resolve(true); }, { flush: "sync" });
    });
  } finally { clearTimeout(timer); stop(); }
}

/** A read for work that belongs to an account and vault, not to one session.
 * A session refresh retires its request, and that reply stays dropped. The read
 * is asked again once `owner` is live, if it is still `admitted` then. Without
 * a refresh a retired request is final, so this can't spin. */
export async function readAcrossRefresh(read, { captureSession, owner, admitted, timeoutMs }) {
  for (;;) {
    const sameSession = captureSession();
    try { return await read(); }
    catch (error) {
      if (!error?.clientScopeRetired || sameSession() || !await whenTrue(owner, timeoutMs) || !admitted()) throw error;
    }
  }
}
