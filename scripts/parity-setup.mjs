// SPDX-License-Identifier: LGPL-3.0-only

/** A single deadline owns both admission and the acknowledgement body. */
export async function provisionParityAccount(api, credentials, {
  request = fetch,
  deadline = ms => AbortSignal.timeout(ms),
} = {}) {
  const setup = await request(`${api}/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...credentials, everybody: "edit", updateId: crypto.randomUUID() }),
    signal: deadline(30_000),
  });
  const ready = await setup.json();
  if (!setup.ok || ready.setupRequired !== false || !ready.access_token) {
    throw new Error(`Deno parity fixture did not create its account: ${setup.status}`);
  }
  return ready;
}
