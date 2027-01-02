import { afterEach, expect, it, vi } from "vitest";
import { createIdentityApi } from "../api.js";
import { createReadRetry, isPassingReadFailure, PAGE_CODE_LOST } from "../readRetry.js";
import { createConnectionLifetime, HIDDEN_GRACE_MS } from "../connectionLifetime.js";
import { retiredContext } from "../sessionContext.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** What a read through api.js rejects with when its browser request ends so. */
async function readFailure(end, { current = () => true, signal } = {}) {
  vi.stubGlobal("XMLHttpRequest", class {
    status = 0; statusText = ""; responseText = ""; onloadend = null;
    open() {} setRequestHeader() {} abort() {} getAllResponseHeaders() { return ""; }
    send() { queueMicrotask(() => end(this)); }
  });
  const api = createIdentityApi({ sessionKey: () => "session", tokens: { getStoredToken: () => "token" } });
  const vault = api.bindVault({ id: "v", name: "work", layout: { mode: "named", revision: 1 } }, current);
  return await vault.http.get("notes/P", { signal }).then(() => { throw Error("the read succeeded"); }, error => error);
}
const answer = status => request => { request.status = status; request.onloadend(); };

it("backs off failed reads, resets on success and retires scheduled work", async () => {
  vi.useFakeTimers(); const refresh = vi.fn(), retry = createReadRetry(refresh, { repeatUnknown: true });
  try {
    for (const delay of [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      const before = refresh.mock.calls.length; retry.failed(Error("offline"));
      await vi.advanceTimersByTimeAsync(delay - 1); expect(refresh).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1); expect(refresh).toHaveBeenCalledTimes(before + 1);
    }
    retry.reset(); retry.failed(Error("offline")); await vi.advanceTimersByTimeAsync(500);
    expect(refresh).toHaveBeenCalledTimes(9);
    retry.failed(Error("offline")); retry.begin(); await vi.advanceTimersByTimeAsync(30000);
    expect(refresh).toHaveBeenCalledTimes(9);
    retry.failed(Error("offline")); retry.dispose(); await vi.advanceTimersByTimeAsync(30000);
    expect(refresh).toHaveBeenCalledTimes(9);
  } finally { retry.dispose(); }
});

it("pauses failed reads while the page is inactive and resumes only pending recovery", async () => {
  vi.useFakeTimers(); const lifetime = createConnectionLifetime(), refresh = vi.fn();
  const retry = createReadRetry(refresh, { lifetime, repeatUnknown: true });
  try {
    lifetime.setVisible(false); await vi.advanceTimersByTimeAsync(HIDDEN_GRACE_MS);
    retry.failed(Error("offline")); await vi.advanceTimersByTimeAsync(30000); expect(refresh).not.toHaveBeenCalled();
    lifetime.setVisible(true); await vi.advanceTimersByTimeAsync(500); expect(refresh).toHaveBeenCalledTimes(1);
    retry.reset(); lifetime.suspendDocument(); lifetime.resumeDocument(); await vi.advanceTimersByTimeAsync(30000);
    expect(refresh).toHaveBeenCalledTimes(1);
    retry.failed(Error("offline")); lifetime.suspendDocument(); await vi.advanceTimersByTimeAsync(30000);
    expect(refresh).toHaveBeenCalledTimes(1);
    lifetime.resumeDocument(); await vi.advanceTimersByTimeAsync(500); expect(refresh).toHaveBeenCalledTimes(2);
  } finally { retry.dispose(); }
});

it("leaves definitive read rejections to explicit authority/identity recovery", async () => {
  vi.useFakeTimers(); const refresh = vi.fn(), retry = createReadRetry(refresh, { repeatUnknown: true });
  try {
    for (const status of [400, 401, 403, 404]) retry.failed({ response: { status } });
    await vi.advanceTimersByTimeAsync(30000); expect(refresh).not.toHaveBeenCalled();
    for (const status of [408, 429, 503]) {
      retry.reset(); retry.failed({ response: { status } }); await vi.advanceTimersByTimeAsync(500);
    }
    expect(refresh).toHaveBeenCalledTimes(3);
  } finally { retry.dispose(); }
});

it.each([
  ["no connection", request => request.onerror(), true],
  ["a dropped request", request => request.onabort(), true],
  ["a timed out request", request => request.ontimeout(), true],
  ...[408, 429, 500, 502, 503, 504].map(status => [`a ${status}`, answer(status), true]),
  ...[400, 401, 403, 404, 409, 410].map(status => [`a ${status}`, answer(status), false]),
])("classes %s as the api reports it", async (_kind, end, passing) => {
  expect(isPassingReadFailure(await readFailure(end))).toBe(passing);
});

it("classes a cancelled request and a retired session or vault as final", async () => {
  const controller = new AbortController();
  const cancelled = await readFailure(() => controller.abort(), { signal: controller.signal });
  let live = true;
  const retired = await readFailure(request => { live = false; answer(200)(request); }, { current: () => live });
  expect([cancelled.code, retired.clientScopeRetired]).toEqual(["ERR_CANCELED", true]);
  expect([cancelled, retired, retiredContext()].map(isPassingReadFailure)).toEqual([false, false, false]);
});

it("classes errors of our own code as final", () => {
  const coded = Object.assign(Error("not a request"), { code: "SOMETHING" });
  expect([TypeError("x is undefined"), Error("offline"), coded, undefined, null].map(isPassingReadFailure))
    .toEqual([false, false, false, false, false]);
});

it("says whether another try is coming and schedules none for a final failure", async () => {
  vi.useFakeTimers(); const refresh = vi.fn(), retry = createReadRetry(refresh);
  const lost = { code: "ERR_NETWORK" };
  expect([retry.failed(TypeError("ours")), retry.failed({ response: { status: 404 } })]).toEqual([false, false]);
  expect(vi.getTimerCount()).toBe(0);
  expect(retry.failed(lost)).toBe(true);
  await vi.advanceTimersByTimeAsync(500); expect(refresh).toHaveBeenCalledTimes(1);
  retry.dispose();
  expect([retry.failed(lost), vi.getTimerCount()]).toEqual([false, 0]);
});
it("lost page code may arrive later", () => {
  expect(isPassingReadFailure(Object.assign(Error("no code"), { code: PAGE_CODE_LOST }))).toBe(true);
});
