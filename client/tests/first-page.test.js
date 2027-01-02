// SPDX-License-Identifier: LGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { ref } from "vue";
import { createWebHistory } from "vue-router";
import { createConnectionLifetime } from "../connectionLifetime.js";
import { createIdentityApplication } from "../identityApplication.js";
import { createClientRouter, pageCode } from "../router.js";
import { createIdentityTokenStorage } from "../tokenStorage.js";
import { writeLastVault } from "../vaultPreferenceScope.js";
import { accountProjection, identityFixtureIO, instanceProjection } from "./helpers/account-projection.js";

const cleanups = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); localStorage.clear(); sessionStorage.clear(); vi.useRealTimers(); });

const answer = (status, data) => Object.assign(Error(`Request failed with status code ${status}`), { response: { status, data } });
const lost = Object.assign(Error("no reply"), { code: "ERR_NETWORK" });
const rights = { canRead: true, canEdit: true, canManageVault: true }, view = { render() {} };

/** The real session, vault state and router, started at `address` like a loaded
 * document. `script` is the server: one function per request, by name. */
async function start(address, { change = () => {}, note = view, token = "alice-token", login = "alice" } = {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const asked = [], messages = [], toasts = [], config = ref({}), lifetime = createConnectionLifetime();
  const tokens = createIdentityTokenStorage({ setCookie() {} }); if (token) tokens.storeToken(token);
  const layout = { mode: "named", revision: 1 }, who = () => accountProjection(tokens.getStoredToken() ? { login } : { guest: true });
  const script = {
    status: () => ({ ...instanceProjection(who()), layout }),
    vaults: () => ({ layout, canCreateVault: false, vaults: tokens.getStoredToken() ? [{ id: "A", name: "a", status: "active", capabilities: rights }] : [] }),
    config: () => ({ ...script.status(), vaultId: "A", capabilities: { ...who().capabilities, ...rights } }),
  };
  change(script, { tokens });
  let busy = 0;
  const read = async name => { asked.push(name); if (++busy > 1) asked.push("two at a time"); try { return await script[name](); } finally { busy--; } };
  const io = identityFixtureIO({ getPluginHostCatalog: async () => ({ plugins: [] }), getNoteIndex: async () => [] }), { bindVault } = io;
  Object.assign(io, { getStatus: () => read("status"), getVaults: () => read("vaults"), bindVault: (target, current) => ({ ...bindVault(target, current), getConfig: () => read("config") }) });
  window.history.pushState(null, "", address); const entries = window.history.length;
  const history = createWebHistory();
  const router = createClientRouter({ history, session: () => app.session, vaults: () => app.vaults, publishFact() {}, setTitle() {}, checkFailed: (error, to) => app.pages.checkFailed(error, to), started: to => app.pages.started(to), ended: to => app.pages.ended(to),
    routeTable: [{ path: "/", name: "home", component: view }, ...["login", "setup", "account"].map(name => ({ path: `/_/${name}`, name, component: view })), { path: "/:path(.*)", name: "note", component: note }] });
  const app = createIdentityApplication({ config: () => config.value, setConfig: value => { config.value = value; }, tokens, transport: io, vaults: { prefix: "" },
    store: { notePaths: [], noteMeta: [], recentlyOpened: [] }, currentRoute: () => router.currentRoute.value, navigate: target => router.push(target), applyBrand() {}, pageLifetime: lifetime,
    startAddress: () => history.location, toast: { add: toast => toasts.push(toast.detail) }, loaded: () => messages.push("app"), failed: state => messages.push(state),
    changes: { setTimer: () => ({}), clearTimer() {} } });
  cleanups.push(async () => { history.destroy(); (await app.dispose()).throwIfFailed(); });
  const idle = async () => { for (let turn = 0; turn < 60; turn++) await Promise.resolve(); };
  // Vue Router opens the address of the document when it is installed.
  const first = router.push(history.location).catch(() => {}); void app.load(); await first; await idle();
  return { app, router, tokens, script, asked, messages, toasts, lifetime, idle,
    /** The next planned try, if there is one. */
    async next() { const waiting = vi.getTimerCount(); await vi.runOnlyPendingTimersAsync(); await idle(); return waiting; },
    page: () => [router.currentRoute.value.fullPath, window.location.pathname + window.location.search + window.location.hash, window.history.length - entries] };
}
const loseOnce = name => script => { const real = script[name]; let first = true; script[name] = () => { if (first) { first = false; throw lost; } return real(); }; };
const guest = { token: null };
const STARTS = [
  ["a note at a line", "/a/Note#source:L3", {}, ["status", "vaults", "config"]],
  ["the vault used last", "/", { remembered: true }, ["status", "vaults", "config"]],
  ["the sign-in page", "/_/login?redirect=/a/Note", guest, ["status", "vaults"]],
  ["a note that needs a sign-in", "/a/Note", guest, ["status", "vaults"]],
];

it.each(STARTS.flatMap(([label, address, options, names]) => names.map(name => [label, name, address, options])))("%s, with %s lost once: the same page as without the loss, by itself", async (_label, name, address, { remembered, ...options }) => {
  if (remembered) writeLastVault("", "alice", "A");
  const fine = await start(address, options), expected = fine.page(); expect(fine.messages.at(-1)).toBe("app");
  await cleanups.pop()(); vi.useRealTimers(); sessionStorage.clear();
  const f = await start(address, { ...options, change: loseOnce(name) });
  expect([f.messages.at(-1), f.app.session.isDisposed()]).toEqual(["waiting", false]);
  await f.next();
  expect([f.page(), f.messages.at(-1), f.messages.filter(state => state === "waiting"), f.toasts, f.asked.includes("two at a time")]).toEqual([expected, "app", ["waiting"], [], false]);
  const before = f.asked.length; await f.next(); expect(f.asked.length).toBe(before);
});

it("every request lost a few times: one try at a time, one message, none while hidden", async () => {
  let down = true;
  const f = await start("/a/Note", { change(script) { for (const name of Object.keys(script)) { const real = script[name]; script[name] = () => { if (down) throw lost; return real(); }; } } });
  for (let turn = 0; turn < 12; turn++) { const before = f.asked.length; expect([await f.next(), f.asked.length > before]).toEqual([1, true]); }
  f.lifetime.suspendDocument(); const before = f.asked.length; expect([await f.next(), f.asked.length]).toEqual([0, before]);
  down = false; f.lifetime.resumeDocument(); await f.next();
  expect([f.page()[0], f.messages, f.asked.includes("two at a time"), f.toasts]).toEqual(["/a/Note", ["waiting", "app"], false, []]);
});

it.each([["status", answer(403)], ["status", new TypeError("x is undefined")], ["vaults", answer(404)], ["config", answer(403)], ["config", answer(404)], ["vaults", new TypeError("x is undefined")]])("%s answered with %s: the final message, and nothing more is asked", async (name, error) => {
  const f = await start("/a/Note", { change(script) { script[name] = () => { throw error; }; } });
  const before = f.asked.length; expect(await f.next()).toBe(0);
  expect([f.messages.at(-1), f.messages.includes("waiting"), f.asked.length]).toEqual(["failed", false, before]);
});

it("a sign-in that ended meanwhile leads to the sign-in page", async () => {
  const f = await start("/a/Note", { change(script, { tokens }) { const { status } = script; let turn = 0; script.status = () => { if (++turn === 1) throw lost; if (tokens.getStoredToken()) throw answer(401); return status(); }; } });
  await f.next(); const asked = f.asked.length; await f.next();
  expect([f.page()[0], f.messages.at(-1), f.tokens.getStoredToken(), f.asked.length]).toEqual(["/_/login?redirect=/a/Note", "app", null, asked]);
});
it("an instance that still needs its set-up leads there", async () => {
  const f = await start("/a/Note", { ...guest, change(script) { const { status } = script; script.status = () => ({ ...status(), setupRequired: true }); loseOnce("status")(script); } });
  await f.next(); const asked = f.asked.length; await f.next();
  expect([f.page()[0], f.messages.at(-1), f.asked.length]).toEqual(["/_/setup?redirect=/a/Note", "app", asked]);
});

// --- The code of a page ----------------------------------------------------------

const missing = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module"));
it("code that is lost on a first load is asked for again, until the page opens", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {}); cleanups.push(() => error.mockRestore());
  let turn = 0; const f = await start("/a/Note", { note: pageCode(() => ++turn < 3 ? missing() : Promise.resolve(view)) });
  expect(f.messages.at(-1)).toBe("waiting"); await f.next(); expect(f.messages.at(-1)).toBe("waiting"); await f.next();
  expect([turn, f.page()[0], f.messages.filter(state => state !== "app"), f.messages.at(-1), f.toasts]).toEqual([3, "/a/Note", ["waiting"], "app", []]);
});
it("code that arrives but fails to run is final: it fails with the same error again", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {}); cleanups.push(() => error.mockRestore());
  const broken = new TypeError("x is undefined"), load = vi.fn(() => Promise.reject(broken)), f = await start("/a/Note", { note: pageCode(load) });
  for (let turn = 0; turn < 4; turn++) await f.next();
  expect([f.messages.at(-1), load.mock.calls.length, error.mock.calls.at(-1)]).toEqual(["failed", 2, [broken]]);
});
it("a newer navigation while the message shows is not overridden by the next try", async () => {
  const f = await start("/a/Note"); await f.router.push("/a/Other"); const { status } = f.script, held = Promise.withResolvers();
  f.script.status = () => { throw lost; }; await f.app.session.logout(); await f.idle(); expect(f.messages.at(-1)).toBe("waiting");
  f.script.status = async () => { await held.promise; return status(); };
  const before = f.asked.length, going = f.router.push("/a/Note"); await f.idle(); const asked = [...f.asked]; expect(asked.slice(before)).toEqual(["status"]);
  await f.next(); await f.next(); expect(f.asked).toEqual(asked);
  held.resolve(); await going; await f.idle();
  // The guest can't read this vault, so the navigation itself leads to the sign-in page.
  expect([f.page()[0], f.messages.at(-1)]).toEqual(["/_/login?redirect=/a/Note", "app"]);
});
it("an error of our own while a first page opens is final, and in the console", async () => {
  const own = new TypeError("x is undefined"), error = vi.spyOn(console, "error").mockImplementation(() => {}); cleanups.push(() => error.mockRestore());
  const f = await start("/a/Note", { change(script) { script.status = () => ({ ...accountProjection(), get setupRequired() { throw own; } }); } });
  const before = f.asked.length; await f.next();
  expect([f.messages.at(-1), f.asked.length]).toEqual(["failed", before]);
});
it("code that is missing while another page is open is said, and the page stays", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {}); cleanups.push(() => error.mockRestore());
  const f = await start("/_/account", { note: pageCode(missing) }), before = f.page();
  await f.router.push("/a/Note").catch(() => {}); await f.idle(); await f.next();
  expect([f.page(), f.toasts, f.messages, error.mock.calls.length]).toEqual([before, ["That page can't be opened right now. Please try again, or reload this page."], ["app"], 1]);
});
it.each([
  ["a note in a folder", "/a/Home/Backups#source:L2", `"Backups"`], ["a note with its file ending", "/a/Backups.md", `"Backups"`],
  ["another page", "/_/account", "That page"], ["a vault's home", "/a/", "That page"], ["an unknown vault", "/c/Backups", "That page"],
])("the message names a note and nothing else: %s", async (_label, address, name) => {
  const f = await start("/a/Note"); f.script.config = f.script.status = () => { throw lost; };
  await f.router.push(address); await f.idle();
  expect(f.toasts).toEqual([`${name} can't be opened right now. Please try again.`]);
});

it("with the app on screen a refused page is said once and never opened later", async () => {
  const f = await start("/a/Note"), { config } = f.script; f.script.config = () => { throw lost; };
  await f.router.push("/a/Other"); await f.idle(); f.script.config = config; f.asked.length = 0;
  await f.next(); await f.next();
  expect([f.page()[0], f.messages, f.toasts.length, f.asked]).toEqual(["/a/Note", ["app"], 1, []]);
});

it("logging out without an answer waits for the sign-in page, and its address does not name the note", async () => {
  const f = await start("/a/Note"), { status } = f.script; f.script.status = () => { throw lost; };
  await f.app.session.logout(); await f.idle(); expect(f.messages).toEqual(["app", "waiting"]);
  await f.next(); expect(f.messages).toEqual(["app", "waiting"]);
  f.script.status = status; await f.next();
  expect([f.page()[0], f.messages, f.toasts]).toEqual(["/_/login", ["app", "waiting", "app"], []]);
});
