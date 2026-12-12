import { beforeEach, expect, it, vi } from "vitest";
import { waitUntil } from "../../../tests/helpers/wait.ts";
import { withNativeMutationReceipt } from "./native-mutation-receipt.mjs";

vi.mock("../../../tests/helpers/wait.ts", async importOriginal => ({
  ...await importOriginal(),
  waitUntil: vi.fn(),
}));
beforeEach(() => vi.resetAllMocks());

const url = "http://globnotes.test/_/api/drivers/home/decisions";
const mutation = { method: "POST", url };
function fixture() {
  const listeners = new Set();
  const session = { page: { onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); } } };
  const emit = (method, params) => { for (const fn of listeners) fn({ method: `Network.${method}`, params }); };
  return {
    session, listeners,
    send: (requestId, request = mutation) => emit("requestWillBeSent", { requestId, request }),
    respond: (requestId, status, responseUrl = url) => emit("responseReceived", { requestId, response: { status, url: responseUrl } }),
    finish: requestId => emit("loadingFinished", { requestId }),
    fail: requestId => emit("loadingFailed", { requestId, errorText: "net::ERR_FAILED" }),
  };
}

it("arms before the gesture and admits only the matching mutation's completed response", async () => {
  const f = fixture();
  waitUntil.mockImplementation(probe => {
    const afterUnrelatedResponse = probe();
    f.respond("decision", 200);
    const afterHeaders = probe();
    f.finish("decision");
    const afterCompletion = probe();
    expect([afterUnrelatedResponse, afterHeaders, afterCompletion]).toEqual([
      { kind: "pending", state: { requestId: "decision", status: undefined, completion: undefined } },
      { kind: "pending", state: { requestId: "decision", status: 200, completion: undefined } },
      { kind: "done", value: { requestId: "decision", status: 200 } },
    ]);
    return afterCompletion.value;
  });
  const act = vi.fn(() => {
    f.send("decision");
    f.send("read", { method: "GET", url }); f.respond("read", 200); f.finish("read");
    f.send("other", { ...mutation, url: `${url}/other` }); f.respond("other", 200); f.finish("other");
  });
  expect(await withNativeMutationReceipt(f.session, mutation, act)).toEqual({ requestId: "decision", status: 200 });
  expect(act).toHaveBeenCalledOnce();
  expect(f.listeners.size).toBe(0);
});

it.each([
  ["refused response", f => { f.respond("decision", 409); f.finish("decision"); }, "Mutation was not acknowledged"],
  ["redirected response", f => { f.respond("decision", 200, `${url}/redirected`); f.finish("decision"); }, "Mutation was not acknowledged"],
  ["failed download", f => { f.respond("decision", 200); f.fail("decision"); }, "Mutation transport failed"],
  ["duplicate request", f => { f.send("duplicate"); f.respond("decision", 200); f.finish("decision"); }, "Multiple mutation requests"],
])("rejects a %s and detaches its listener", async (_name, emit, reason) => {
  const f = fixture();
  waitUntil.mockImplementation(probe => {
    const observation = probe();
    expect(observation).toMatchObject({ kind: "failed", reason });
    throw Error(observation.reason);
  });
  await expect(withNativeMutationReceipt(f.session, mutation, () => {
    f.send("decision"); emit(f);
  })).rejects.toThrow(reason);
  expect(f.listeners.size).toBe(0);
});

it("propagates a failed gesture without waiting for a receipt or leaking its listener", async () => {
  const f = fixture(), reason = Error("click refused");
  await expect(withNativeMutationReceipt(f.session, mutation, () => { throw reason; })).rejects.toBe(reason);
  expect(waitUntil).not.toHaveBeenCalled();
  expect(f.listeners.size).toBe(0);
});
