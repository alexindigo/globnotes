import { expect, it, vi } from "vitest";
import { provisionParityAccount } from "../../scripts/parity-setup.mjs";

const credentials = { username: "fixture", password: "private" };
const api = "http://fixture/_/api";
it("parity setup submits exactly one account and accepts its acknowledgement", async () => {
  const ready = { setupRequired: false, access_token: "fixture-session" };
  const request = vi.fn(async () => Response.json(ready));
  expect(await provisionParityAccount(api, credentials, { request })).toEqual(ready);
  const [[url, options]] = request.mock.calls;
  expect([url, options.method, options.headers, JSON.parse(options.body), options.signal instanceof AbortSignal]).toEqual([
    `${api}/setup`, "POST", { "content-type": "application/json" }, { ...credentials, everybody: "edit", updateId: expect.any(String) }, true,
  ]);
});

it.each(["headers", "body"])("the parity deadline rejects a stalled setup %s", async phase => {
  const controller = new AbortController(), entered = Promise.withResolvers();
  const deadline = vi.fn(() => controller.signal);
  const request = vi.fn(async (_url, { signal }) => {
    const stall = () => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      entered.resolve();
    });
    return phase === "headers" ? await stall() : { ok: true, json: stall };
  });
  const setup = provisionParityAccount(api, credentials, { request, deadline });
  const reason = new DOMException("Fixture deadline", "TimeoutError");
  const rejected = expect(setup).rejects.toBe(reason);
  try { await entered.promise; expect(deadline.mock.calls).toEqual([[30_000]]); }
  finally { controller.abort(reason); }
  await rejected;
});
