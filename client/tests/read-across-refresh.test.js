// SPDX-License-Identifier: LGPL-3.0-only
import { afterEach, expect, it, vi } from "vitest";
import { ref } from "vue";
import { readAcrossRefresh, whenTrue } from "../readAcrossRefresh.js";
import { bindContext, retiredContext } from "../sessionContext.js";

afterEach(() => { vi.useRealTimers(); });

function fixture() {
  const session = ref(1), live = ref(true), admitted = vi.fn(() => true);
  return { session, live, admitted, refresh() { session.value++; },
    options: { captureSession: () => bindContext(() => true, () => session.value), owner: () => live.value, admitted, timeoutMs: 20 } };
}

it("waits for a condition, and gives up at the deadline", async () => {
  vi.useFakeTimers();
  const holds = ref(false), waiting = whenTrue(() => holds.value, 20);
  holds.value = true;
  expect(await waiting).toBe(true);
  expect(await whenTrue(() => holds.value, 20)).toBe(true);
  holds.value = false;
  const late = whenTrue(() => holds.value, 20);
  await vi.advanceTimersByTimeAsync(20);
  expect([await late, vi.getTimerCount()]).toEqual([false, 0]);
});
it("asks again after each refresh and returns only the live answer", async () => {
  const f = fixture();
  const read = vi.fn(async () => { if (f.session.value < 3) { f.refresh(); throw retiredContext(); } return "live"; });
  expect([await readAcrossRefresh(read, f.options), read.mock.calls.length]).toEqual(["live", 3]);
});
it("waits until the refreshed session is live before asking again", async () => {
  const f = fixture(), asked = [], refreshed = Promise.withResolvers();
  const reading = readAcrossRefresh(async () => {
    asked.push(f.live.value);
    if (asked.length > 1) return "live";
    f.live.value = false; f.refresh(); refreshed.resolve(); throw retiredContext();
  }, f.options);
  await refreshed.promise; f.live.value = true;
  expect([await reading, asked]).toEqual(["live", [true, true]]);
});
it.each([
  ["another failure", f => { f.refresh(); return Error("offline"); }],
  ["no refresh happened", () => retiredContext()],
  ["the owner never returns", f => { f.refresh(); f.live.value = false; return retiredContext(); }],
  ["it is no longer admitted", f => { f.refresh(); f.admitted.mockReturnValue(false); return retiredContext(); }],
])("does not ask again: %s", async (_, fail) => {
  const f = fixture(); let error;
  const read = vi.fn(async () => { throw error = fail(f); });
  const caught = await readAcrossRefresh(read, f.options).then(() => null, reason => reason);
  expect([caught === error, read.mock.calls.length]).toEqual([true, 1]);
});
