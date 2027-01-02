// SPDX-License-Identifier: LGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createWebHistory, isNavigationFailure, NavigationFailureType } from "vue-router";
import { createClientRouter } from "../router.js";
import { createVaultState } from "../vaultState.js";
import { announceSavedAddress } from "../addressUpdates.js";
import { boundedMilestone } from "./helpers/bounded-milestone.js";
import { clearLastVault, writeLastVault } from "../vaultPreferenceScope.js";

const cleanups = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const lost = new Error("Network Error");
const capabilities = { canRead: true, canEdit: true, canManageVault: false };
const principal = { kind: "account", id: "alice", login: "alice" };
const view = { render() {} };

/** The real router and vault state; `answers.config` is the server's side of a page's check. */
async function fixture() {
  const asked = [], opened = [], checkFailed = vi.fn(), entries = ["a", "b"].map(name => ({ id: name.toUpperCase(), name, status: "active", capabilities }));
  const live = { principal, accountId: "alice", sessionGeneration: "s1", capabilities }, session = { projection: null };
  const answers = { config: target => ({ ...live, vaultId: target.id }), status: () => ({ ...live, capabilities: { ...capabilities, canRead: false } }) };
  const read = async (name, answer) => { asked.push(name); return await answer(); };
  const vaults = createVaultState({ prefix: "", captureCredential: () => () => true, liveProjection: () => session.projection,
    acceptProjection: projection => { session.projection = projection; }, io: {
    getVaults: () => read("vaults", () => ({ layout: { mode: "named", revision: 1 }, canCreateVault: false, vaults: entries })),
    getStatus: () => read("status", () => answers.status()),
    bindVault: target => ({ getConfig: () => read(`config ${target.name}`, () => answers.config(target)) }),
  } });
  const identity = { state: { ready: true }, captureCredential: () => () => true,
    routeStatus: async () => ({ config: await read("route status", () => answers.status()), current: () => true }) };
  window.history.replaceState(null, "", "/");
  const history = createWebHistory(), { position: start } = window.history.state;
  const router = createClientRouter({ history, session: () => identity, vaults: () => vaults, checkFailed, setTitle() {}, publishFact: (_topic, { path }) => opened.push(path), routeTable: [
    { path: "/", name: "home", component: view }, { path: "/_/login", name: "login", component: view },
    { path: "/_/account", name: "account", component: view }, { path: "/:path(.*)", name: "note", component: view },
  ] });
  cleanups.push(async () => { clearLastVault("", "alice"); history.destroy(); await vaults.dispose(); });
  for (const path of ["/a/One", "/a/Two", "/b/Three"]) await router.push(path);
  asked.length = 0;
  const where = () => [router.currentRoute.value.fullPath, window.location.pathname, window.history.state.position - start, vaults.snapshot().selected?.id];
  /** A browser history step, until Vue Router is done with it and the address is back where it belongs. */
  async function step(delta, settled) {
    const ended = Promise.withResolvers(), stop = router.afterEach((_to, _from, failure) => { stop(); ended.resolve(failure); });
    window.history.go(delta);
    const failure = await boundedMilestone(ended.promise, "history step ended");
    if (window.location.pathname !== settled) await boundedMilestone(new Promise(resolve => window.addEventListener("popstate", resolve, { once: true })), "address restored");
    return failure;
  }
  return { router, vaults, session, asked, opened, answers, checkFailed, where, step };
}

it.each([
  ["a link in the same vault", f => f.router.push("/b/Four")],
  ["another vault", f => f.router.push("/a/One")],
  ["an account page", f => f.router.push("/_/account")],
  ["the vault list", f => f.router.push("/?choose=1")],
  ["an unknown vault", f => f.router.push("/c/Five")],
  ["Back", f => f.step(-1, "/b/Three")],
  ["two steps Back", f => f.step(-2, "/b/Three")],
])("a lost check refuses %s, leaves page, address and history position, and reports it once", async (_label, go) => {
  const f = await fixture(), before = f.where();
  f.answers.config = f.answers.status = () => { throw lost; };
  const failure = await go(f);
  expect(isNavigationFailure(failure, NavigationFailureType.aborted)).toBe(true);
  expect(f.where()).toEqual(before);
  expect(f.checkFailed.mock.calls).toEqual([[lost]]);
});

it("the same link, Back and Forward work once the server answers again", async () => {
  const f = await fixture(), { config } = f.answers;
  f.answers.config = () => { throw lost; };
  await f.router.push("/a/One"); await f.step(-1, "/b/Three");
  f.answers.config = config;
  expect(await f.step(-1, "/a/Two")).toBeUndefined();
  expect(await f.step(1, "/b/Three")).toBeUndefined();
  expect(await f.router.push("/a/One")).toBeUndefined();
  expect(f.where()).toEqual(["/a/One", "/a/One", 3, "A"]);
});

it("a superseded navigation reports nothing when its check is lost later", async () => {
  const f = await fixture(), { config } = f.answers, entered = Promise.withResolvers(), held = Promise.withResolvers();
  f.answers.config = () => { entered.resolve(); return held.promise; };
  const first = f.router.push("/b/Five");
  await boundedMilestone(entered.promise, "the first check was sent");
  f.answers.config = config;
  expect(await f.router.push("/b/Four")).toBeUndefined();
  held.reject(lost);
  expect(await first).toBeTruthy();
  expect([f.where(), f.checkFailed.mock.calls]).toEqual([["/b/Four", "/b/Four", 3, "B"], []]);
});

it("a lost check of the remembered vault refuses the whole navigation and is reported once", async () => {
  const f = await fixture(), before = f.where();
  writeLastVault("", "alice", "A");
  f.answers.config = () => { throw lost; };
  expect(isNavigationFailure(await f.router.push("/"), NavigationFailureType.aborted)).toBe(true);
  expect([f.where(), f.asked, f.checkFailed.mock.calls]).toEqual([before, ["status", "config a"], [[lost]]]);
});

it.each([403, 404, 429, 500, 503])("an answer %s to the check also leaves the open page", async status => {
  const f = await fixture(), before = f.where(), refusal = Object.assign(new Error("refused"), { response: { status } });
  f.answers.config = () => { throw refusal; };
  expect(isNavigationFailure(await f.router.push("/b/Four"), NavigationFailureType.aborted)).toBe(true);
  expect([f.where(), f.checkFailed.mock.calls]).toEqual([before, [[refusal]]]);
});

const aborted = failure => isNavigationFailure(failure, NavigationFailureType.aborted);

it("a new part after # asks nothing, also with Back and Forward, and works without a server", async () => {
  const f = await fixture();
  f.answers.config = f.answers.status = () => { throw lost; };
  expect(await f.router.replace("/b/Three#source:L2")).toBeUndefined();
  expect(await f.router.push("/b/Three#edit")).toBeUndefined();
  expect(await f.router.push("/b/Three")).toBeUndefined();
  expect(await f.step(-1, "/b/Three")).toBeUndefined();
  expect(f.router.currentRoute.value.hash).toBe("#edit");
  expect(await f.step(-1, "/b/Three")).toBeUndefined();
  expect(f.router.currentRoute.value.hash).toBe("#source:L2");
  expect(await f.step(2, "/b/Three")).toBeUndefined();
  expect([f.where(), f.asked, f.checkFailed.mock.calls]).toEqual([["/b/Three", "/b/Three", 4, "B"], [], []]);
});

it.each([
  ["without a live session", f => { f.session.projection = null; }],
  ["when the live session is for another vault", f => { f.session.projection = { ...f.session.projection, vaultId: "A" }; }],
  ["when the live session may no longer read", f => { f.session.projection = { ...f.session.projection, capabilities: { ...capabilities, canRead: false } }; }],
])("a new part after # is refused quietly %s", async (_label, change) => {
  const f = await fixture(), before = f.where();
  change(f);
  expect(aborted(await f.router.replace("/b/Three#source:L2"))).toBe(true);
  expect([f.where(), f.asked, f.checkFailed.mock.calls]).toEqual([before, [], []]);
});

it.each([
  ["another path", "/b/Four#source:L2", "config b"],
  ["another query", "/b/Three?x=1#source:L2", "config b"],
  ["another vault", "/a/Three#source:L2", "config a"],
])("%s is not an address of the open page: it asks, every time", async (_label, address, question) => {
  const f = await fixture();
  expect(await f.router.push(address)).toBeUndefined();
  await f.router.push("/b/Three");
  f.asked.length = 0;
  expect(await f.router.push(address)).toBeUndefined();
  expect(f.asked).toEqual([question]);
});

it("opening a page asks the server each time, also the one opened before", async () => {
  const f = await fixture();
  for (const path of ["/b/Four", "/b/Three", "/b/Four", "/a/One"]) expect(await f.router.push(path)).toBeUndefined();
  expect(f.asked).toEqual(["config b", "config b", "config b", "config a"]);
});

it("the address of a note that was just saved asks nothing, once", async () => {
  const f = await fixture(), { config } = f.answers;
  f.answers.config = () => { throw lost; };
  announceSavedAddress(f.router, { fullPath: "/b/Renamed#source:L1", path: "Renamed" }, () => true);
  expect(await f.router.replace("/b/Renamed#source:L1")).toBeUndefined();
  expect([f.where(), f.asked, f.opened.at(-1)]).toEqual([["/b/Renamed#source:L1", "/b/Renamed", 2, "B"], [], "Renamed"]);
  f.answers.config = config;
  await f.router.push("/b/Three"); f.asked.length = 0;
  await f.router.push("/b/Renamed#source:L1");
  expect(f.asked).toEqual(["config b"]);
});

it.each([
  ["withdrawn", f => announceSavedAddress(f.router, { fullPath: "/b/Renamed", path: "Renamed" }, () => true)()],
  ["no longer current", f => { announceSavedAddress(f.router, { fullPath: "/b/Renamed", path: "Renamed" }, () => false); }],
  ["for another address", f => { announceSavedAddress(f.router, { fullPath: "/b/Other", path: "Other" }, () => true); }],
])("an announcement %s opens nothing unasked", async (_label, announce) => {
  const f = await fixture();
  announce(f);
  await f.router.replace("/b/Renamed");
  expect(f.asked).toEqual(["config b"]);
});

it("an announced address in another vault is refused quietly", async () => {
  const f = await fixture(), before = f.where();
  announceSavedAddress(f.router, { fullPath: "/a/Renamed", path: "Renamed" }, () => true);
  expect(aborted(await f.router.replace("/a/Renamed"))).toBe(true);
  expect([f.where(), f.asked, f.checkFailed.mock.calls]).toEqual([before, [], []]);
});
