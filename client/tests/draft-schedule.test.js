// SPDX-License-Identifier: LGPL-3.0-only
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDraftSchedule } from "../draftSchedule.js";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => vi.useRealTimers());

/** A change at each of these times; answers when the draft was written. */
function written(changes, { cancelAt } = {}) {
  const writes = [], schedule = createDraftSchedule(() => writes.push(Date.now()));
  for (const at of changes) { vi.advanceTimersByTime(at - Date.now()); schedule.changed(); }
  if (cancelAt !== undefined) { vi.advanceTimersByTime(cancelAt - Date.now()); schedule.cancel(); }
  vi.advanceTimersByTime(60_000);
  return writes;
}
const steady = (from, to, every) => Array.from({ length: (to - from) / every + 1 }, (_, index) => from + index * every);

it.each([
  ["one change: after a pause of a second", [0], [1000]],
  ["a few quick changes: once, a second after the last", [0, 300, 900], [1900]],
  ["steady typing: every 5 seconds from the first unwritten change, and once at the end", steady(0, 12_000, 500), [5000, 10_000, 13_000]],
  ["the 5 seconds start again with the next change after a draft", [0, ...steady(3000, 9000, 500)], [1000, 8000, 10_000]],
])("%s", (_label, changes, expected) => {
  expect(written(changes)).toEqual(expected);
});

it("cancelling drops both, and a later change starts over", () => {
  expect(written(steady(0, 2000, 500), { cancelAt: 2200 })).toEqual([]);
  const writes = [], schedule = createDraftSchedule(() => writes.push(Date.now())), start = Date.now();
  schedule.changed(); schedule.cancel(); vi.advanceTimersByTime(4500); schedule.changed(); vi.advanceTimersByTime(900);
  expect(writes).toEqual([]);
  vi.advanceTimersByTime(100);
  expect(writes).toEqual([start + 5500]);
});
