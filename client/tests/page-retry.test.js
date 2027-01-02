// SPDX-License-Identifier: LGPL-3.0-only
import { afterEach, expect, it, vi } from "vitest";
import { createConnectionLifetime, HIDDEN_GRACE_MS } from "../connectionLifetime.js";
import { createPageRetry } from "../pageRetry.js";

const closes = [];
afterEach(() => { closes.splice(0).forEach(close => close()); vi.useRealTimers(); });
const lost = Object.assign(Error("no reply"), { code: "ERR_NETWORK" }), refused = status => Object.assign(Error("refused"), { response: { status } });

/** Each try is a navigation: the router says when it starts and ends, and
 * `outcome(retry, address)` is what is reported in between. */
function fixture(outcome = () => {}) {
  vi.useFakeTimers();
  const opened = [], gaveUp = vi.fn(), lifetime = createConnectionLifetime();
  async function navigate(address, report = outcome) {
    const to = { fullPath: address };
    retry.started(to); await report(retry, address); retry.ended(to);
  }
  const retry = createPageRetry({ startAddress: () => "/start#L3", gaveUp, lifetime, async open(address) { opened.push(address); await navigate(address); } });
  closes.push(retry.dispose);
  return { retry, opened, gaveUp, lifetime, navigate, next: () => vi.runOnlyPendingTimersAsync() };
}

it("opens the refused page again until it opened", async () => {
  let turn = 0; const f = fixture((retry, address) => ++turn < 3 ? retry.refused(lost, address) : retry.opened());
  expect(f.retry.refused(lost, "/a/Note")).toBe(true);
  for (let i = 0; i < 6; i++) await f.next();
  expect([f.opened, f.gaveUp.mock.calls, vi.getTimerCount()]).toEqual([["/a/Note", "/a/Note", "/a/Note"], [], 0]);
});
it("without a refused page it opens the address the app was started with, and a later refusal says which one", async () => {
  const f = fixture(retry => { retry.refused(lost, "/a/"); });
  f.retry.refused(lost); await f.next(); await f.next();
  expect(f.opened).toEqual(["/start#L3", "/a/"]);
});
it("a second report without an address keeps the page that was refused, and plans one try", async () => {
  const f = fixture(retry => retry.opened());
  f.retry.refused(lost, "/_/login"); f.retry.refused(lost);
  expect(vi.getTimerCount()).toBe(1); await f.next(); await f.next();
  expect(f.opened).toEqual(["/_/login"]);
});
it.each([["403", refused(403)], ["404", refused(404)], ["an error of our own", new TypeError("x is undefined")]])("%s is final, also while a try was planned", async (_label, error) => {
  const f = fixture();
  f.retry.refused(lost, "/a/Note");
  expect(f.retry.refused(error, "/a/Note")).toBe(false);
  await f.next();
  expect([f.opened, vi.getTimerCount()]).toEqual([[], 0]);
});
it("a try that is refused without a reason ends the wait", async () => {
  const f = fixture();
  f.retry.refused(lost, "/a/Note"); await f.next();
  expect([f.opened, f.gaveUp.mock.calls.length, vi.getTimerCount()]).toEqual([["/a/Note"], 1, 0]);
});
it("sends nothing while the page is hidden, and goes on when it is shown", async () => {
  const f = fixture(retry => retry.opened());
  f.retry.refused(lost, "/a/Note"); f.lifetime.setVisible(false); f.lifetime.suspendDocument();
  await vi.advanceTimersByTimeAsync(HIDDEN_GRACE_MS * 10); expect(f.opened).toEqual([]);
  f.lifetime.setVisible(true); f.lifetime.resumeDocument(); await f.next();
  expect(f.opened).toEqual(["/a/Note"]);
});
it("an opened page and disposal end it, also during a try", async () => {
  const held = Promise.withResolvers(), f = fixture(() => held.promise);
  f.retry.refused(lost, "/a/Note"); f.retry.opened(); await f.next(); expect(f.opened).toEqual([]);
  f.retry.refused(lost, "/a/Note"); await f.next(); f.retry.dispose(); held.resolve(); await f.next();
  expect([f.opened, f.gaveUp.mock.calls, vi.getTimerCount()]).toEqual([["/a/Note"], [], 0]);
});

// --- Somebody goes elsewhere while the message shows ------------------------------

it("a newer navigation holds the planned try back, and takes its place if it is refused", async () => {
  const held = Promise.withResolvers(), f = fixture(retry => retry.opened());
  f.retry.refused(lost, "/a/Note"); const going = f.navigate("/b/Other", async retry => { await held.promise; retry.refused(lost, "/b/Other"); });
  await f.next(); expect([f.opened, vi.getTimerCount()]).toEqual([[], 0]);
  held.resolve(); await going; await f.next();
  expect([f.opened, f.gaveUp.mock.calls]).toEqual([["/b/Other"], []]);
});
it("a newer navigation that is refused without a reason ends the wait", async () => {
  const f = fixture(); f.retry.refused(lost, "/a/Note"); await f.navigate("/b/Other");
  expect([f.gaveUp.mock.calls.length, vi.getTimerCount()]).toEqual([1, 0]);
});
it("the end of a replaced try says nothing about the newer navigation", async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers(), f = fixture(() => first.promise);
  f.retry.refused(lost, "/a/Note"); await f.next();
  const going = f.navigate("/b/Other", async retry => { await second.promise; retry.opened(); });
  first.resolve(); await f.next(); expect(f.gaveUp).not.toHaveBeenCalled();
  second.resolve(); await going; expect(f.gaveUp).not.toHaveBeenCalled();
});
it("navigations say nothing while no message waits", async () => {
  const f = fixture(); await f.navigate("/a/Note"); await f.navigate("/b/Other", retry => retry.opened()); await f.navigate("/a/Note");
  expect([f.gaveUp.mock.calls, vi.getTimerCount()]).toEqual([[], 0]);
});
