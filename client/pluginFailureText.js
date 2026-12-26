// SPDX-License-Identifier: LGPL-3.0-only

const next = {
  scheduled: "Trying again.",
  manual: "Turn it off and on to try again.",
};

/** What Settings says about a plugin that is not running, or null. `failure` is
 * the server's current reason; it stays while a later attempt is starting. */
export function pluginFailureText({ status, failure, diagnostics }) {
  if (!failure) return status === "failed" ? `Failed: ${diagnostics?.[0]?.detail ?? "runtime error"}` : null;
  const advice = next[failure.retry];
  return advice ? `Failed: ${failure.detail.replace(/\.$/, "")}. ${advice}` : `Failed: ${failure.detail}`;
}
