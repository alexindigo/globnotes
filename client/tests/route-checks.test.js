// SPDX-License-Identifier: LGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createWebHistory, isNavigationFailure, NavigationFailureType } from "vue-router";
import { createClientRouter } from "../router.js";
import { createVaultState } from "../vaultState.js";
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
  const asked = [], checkFailed = vi.fn(), entries = ["a", "b"].map(name => ({ id: name.toUpperCase(), name, status: "active", capabilities }));
  const live = { principal, accountId: "alice", sessionGeneration: "s1", capabilities };
  const answers = { config: target => ({ ...live, vaultId: target.id }), status: () => ({ ...live, capabilities: { ...capabilities, canRead: false } }) };
  const read = async (name, answer) => { asked.push(name); return await answer(); };
  const vaults = createVaultState({ prefix: "", captureCredential: () => () => true, io: {
    getVaults: () => read("vaults", () => ({ layout: { mode: "named", revision: 1 }, canCreateVault: false, vaults: entries })),
    getStatus: () => read("status", () => answers.status()),
    bindVault: target => ({ getConfig: () => read(`config ${target.name}`, () => answers.config(target)) }),
  } });
  const identity = { state: { ready: true }, captureCredential: () => () => true,
    routeStatus: async () => ({ config: await read("route status", () => answers.status()), current: () => true }) };
  window.history.replaceState(null, "", "/");
  const history = createWebHistory(), { position: start } = window.history.state;
  const router = createClientRouter({ history, session: () => identity, vaults: () => vaults, checkFailed, setTitle() {}, publishFact() {}, routeTable: [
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
  return { router, vaults, asked, answers, checkFailed, where, step };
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
