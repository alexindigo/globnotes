import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createConnectionLifetime, HIDDEN_GRACE_MS } from "../connectionLifetime.js";
import { createListRead } from "../listRead.js";

const lost = { code: "ERR_NETWORK" }, refused = { response: { status: 404 } };
const owners = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => { for (const owner of owners.splice(0)) owner.dispose(); vi.useRealTimers(); });

/** A list whose reads are held until the test ends them. */
function held(options = {}) {
  const reads = [], shown = [], failed = vi.fn();
  const list = createListRead({ failed, ...options, async load(isCurrent) {
    const value = await new Promise((answer, fail) => reads.push({ answer, fail }));
    if (isCurrent()) shown.push(value);
  } });
  owners.push(list);
  return { list, reads, shown, failed, status: () => list.status.value };
}
const flush = () => vi.advanceTimersByTimeAsync(0);

it("goes from loading over retrying to ready, with one request or one timer at a time", async () => {
  const s = held(), events = [];
  const note = () => events.push([s.status(), s.reads.length, vi.getTimerCount()]);
  const first = s.list.start(); note();
  s.reads[0].fail(lost); expect(await first).toBe(false); note();
  await vi.advanceTimersToNextTimerAsync(); note();
  s.reads[1].answer("rows"); await flush(); note();
  expect(events).toEqual([["loading", 1, 0], ["retrying", 1, 1], ["retrying", 2, 0], ["ready", 2, 0]]);
  expect([s.shown, s.failed.mock.calls]).toEqual([["rows"], []]);
});

it("stays ready while only a refresh is lost", async () => {
  const s = held();
  s.list.start(); s.reads[0].answer("old"); await flush();
  s.list.start(); s.reads[1].fail(lost); await flush();
  expect([s.status(), vi.getTimerCount()]).toEqual(["ready", 1]);
  await vi.advanceTimersToNextTimerAsync(); s.reads[2].answer("new"); await flush();
  expect([s.status(), s.shown, s.failed.mock.calls]).toEqual(["ready", ["old", "new"], []]);
});

it.each([[true, "ready"], [false, "failed"]])("reports a refused refresh once (keepsAnswer %s: %s)", async (keepsAnswer, after) => {
  const s = held({ keepsAnswer });
  s.list.start(); s.reads[0].answer("old"); await flush();
  s.list.start(); s.reads[1].fail(refused); await flush();
  expect([s.status(), s.failed.mock.calls, vi.getTimerCount()]).toEqual([after, [[refused]], 0]);
});

it("is failed after a refused first read, until a later one is answered", async () => {
  const s = held();
  s.list.start(); s.reads[0].fail(refused); await flush();
  expect([s.status(), vi.getTimerCount()]).toEqual(["failed", 0]);
  s.list.start(); expect(s.status()).toBe("failed");
  s.reads[1].answer("rows"); await flush(); expect(s.status()).toBe("ready");
});

it.each(["newer", "clear", "dispose", "context"])("a %s read, context or end makes every older reply meaningless", async change => {
  for (const outcome of ["answer", "fail"]) {
    const s = held(); let current = true;
    const first = s.list.start(() => current);
    if (change === "newer") s.list.start();
    if (change === "clear") s.list.clear();
    if (change === "dispose") s.list.dispose();
    if (change === "context") current = false;
    s.reads[0][outcome](lost);
    expect(await first).toBe(false);
    expect([s.status(), s.shown, s.failed.mock.calls, vi.getTimerCount()]).toEqual(["loading", [], [], 0]);
  }
});

it("clear forgets the answer and the coming try", async () => {
  const s = held();
  s.list.start(); s.reads[0].answer("old"); await flush();
  s.list.start(); s.reads[1].fail(lost); await flush(); expect(vi.getTimerCount()).toBe(1);
  s.list.clear();
  expect([s.status(), vi.getTimerCount(), s.reads.length]).toEqual(["loading", 0, 2]);
});

it("asks for nothing more once the context it was started for has ended", async () => {
  const s = held(); let current = true;
  s.list.start(() => current); s.reads[0].fail(lost); await flush();
  current = false; await vi.advanceTimersToNextTimerAsync();
  expect([s.reads.length, vi.getTimerCount()]).toEqual([1, 0]);
});

it("repeats nothing while the page is hidden, and goes on once it is shown", async () => {
  const lifetime = createConnectionLifetime(), s = held({ lifetime });
  s.list.start();
  lifetime.setVisible(false); await vi.advanceTimersByTimeAsync(HIDDEN_GRACE_MS);
  s.reads[0].fail(lost); await flush();
  expect([s.status(), vi.getTimerCount(), s.reads.length]).toEqual(["retrying", 0, 1]);
  lifetime.setVisible(true); await vi.advanceTimersToNextTimerAsync();
  expect(s.reads.length).toBe(2);
});
