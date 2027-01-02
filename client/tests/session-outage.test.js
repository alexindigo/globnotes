// SPDX-License-Identifier: LGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { ref } from "vue";
import { createWebHistory } from "vue-router";
import { createConnectionLifetime } from "../connectionLifetime.js";
import { createIdentityApplication } from "../identityApplication.js";
import { createClientRouter } from "../router.js";
import { createIdentityTokenStorage } from "../tokenStorage.js";
import { accountProjection, identityFixtureIO, instanceProjection } from "./helpers/account-projection.js";

const cleanups = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); localStorage.clear(); sessionStorage.clear(); });

const refused = (status, data) => Object.assign(Error(`Request failed with status code ${status}`), { status, response: { status, data } });
const noReply = code => Object.assign(Error("no reply"), { code });
const full = { canRead: true, canEdit: true, canManageVault: true }, none = { canRead: false, canEdit: false, canManageVault: false };
const NO_ANSWER = [["a lost reply", noReply("ERR_NETWORK")], ["a timeout", noReply("ECONNABORTED")], ...[408, 429, 500, 501, 502, 503, 504].map(status => [String(status), refused(status)])];

/** The real session, vault state, router and recovery owner with a note open.
 * `script` is the server: one function per request, by name. */
async function open() {
  const asked = [], shown = [], timers = [], config = ref(null), lifetime = createConnectionLifetime({ setTimer: fn => fn(), clearTimer() {} });
  const server = { revision: 1, vault: { id: "A", name: "a", status: "active", capabilities: full } };
  const layout = () => ({ mode: "named", revision: server.revision }), status = () => ({ ...instanceProjection(accountProjection()), layout: layout() });
  const script = {
    status, vaults: () => ({ layout: layout(), canCreateVault: false, vaults: server.vault ? [server.vault] : [] }),
    config: () => ({ ...status(), vaultId: "A", capabilities: { ...status().capabilities, ...server.vault.capabilities } }),
  };
  let busy = 0;
  const read = async (name, options) => {
    asked.push(name); if (++busy > 1) asked.push("two at a time");
    try { return await script[name](options); } finally { busy--; }
  };
  const io = identityFixtureIO({ getPluginHostCatalog: async () => ({ plugins: [] }), getNoteIndex: async () => [] }), { bindVault } = io;
  Object.assign(io, { getStatus: options => read("status", options), getVaults: options => read("vaults", options),
    bindVault: (target, current) => ({ ...bindVault(target, current), getConfig: options => read("config", options) }) });
  const tokens = createIdentityTokenStorage({ setCookie() {} }); tokens.storeToken("alice-token");
  window.history.replaceState(null, "", "/");
  const history = createWebHistory(), view = { render() {} };
  const router = createClientRouter({ history, session: () => app.session, vaults: () => app.vaults, publishFact() {}, setTitle() {}, routeTable: [
    { path: "/", name: "home", component: view }, { path: "/_/login", name: "login", component: view }, { path: "/:path(.*)", name: "note", component: view }] });
  const app = createIdentityApplication({ config: () => config.value, setConfig: value => { config.value = value; shown.push(value.capabilities.canRead); },
    tokens, transport: io, vaults: { prefix: "" }, store: { notePaths: [], noteMeta: [], recentlyOpened: [] },
    currentRoute: () => router.currentRoute.value, navigate: target => router.push(target), applyBrand() {}, toast: { add() {} },
    changes: { lifetime, setTimer: fn => { const timer = { fn }; timers.push(timer); return timer; }, clearTimer: timer => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); } } });
  cleanups.push(async () => { history.destroy(); (await app.dispose()).throwIfFailed(); });
  config.value = status(); await app.load(); await router.push("/a/Note");
  const rights = () => [app.session.state.valid, config.value.vaultId ?? null, config.value.capabilities.canRead];
  const idle = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve(); };
  asked.length = shown.length = 0;
  return { app, script, server, asked, shown, timers, lifetime, tokens, router, rights, idle,
    /** The background check, and everything it starts by itself. */
    async check() { const result = await app.session.refreshLive(); await idle(); return result; },
    /** The next try that is waiting. */
    async next() { const timer = timers.shift(); if (!timer) return false; timer.fn(); await idle(); return true; } };
}
const once = (script, name, answer) => { const real = script[name]; let left = 1; script[name] = (...args) => { if (left-- > 0) return answer(...args); return real(...args); }; };
const fail = error => () => { throw error; };
const OPEN = [true, "A", true], AWAY = [false, "A", false];

for (const name of ["status", "config"]) it.each(NO_ANSWER)(`${name} answered once with %s: the page has its vault back by itself`, async (_label, error) => {
  const f = await open(); once(f.script, name, fail(error)); await f.check(); while (await f.next());
  expect(f.rights()).toEqual(OPEN);
});
it.each(NO_ANSWER)("the vault list answered once with %s: the page has its vault back by itself", async (_label, error) => {
  const f = await open(); f.server.revision = 2; once(f.script, "vaults", fail(error)); await f.check(); while (await f.next());
  expect(f.rights()).toEqual(OPEN);
});
it.each(NO_ANSWER)("every request lost with %s: each is asked again until all have answered", async (_label, error) => {
  const f = await open(); f.server.revision = 2; for (const name of ["status", "vaults", "config"]) once(f.script, name, fail(error));
  await f.check(); while (await f.next()); expect(f.rights()).toEqual(OPEN); expect(f.asked).not.toContain("two at a time");
});
it("a proxy's page instead of the config is no answer", async () => {
  const f = await open(); once(f.script, "config", () => "<html>Starting</html>"); await f.check(); while (await f.next()); expect(f.rights()).toEqual(OPEN);
});
it("a lost vault list that another read joined is no answer", async () => {
  const f = await open(); f.server.revision = 2; const first = Promise.withResolvers(), second = Promise.withResolvers(), real = f.script.vaults;
  const replies = [first.promise, second.promise]; f.script.vaults = () => replies.shift() ?? real();
  const checking = f.check(); await f.idle(); const other = f.app.vaults.refresh().catch(() => "lost"); await f.idle();
  first.resolve(real()); second.reject(refused(503)); expect(await other).toBe("lost"); await checking; while (await f.next()); expect(f.rights()).toEqual(OPEN);
});
it.each([404, 400, 405, 410])("while it recovers, %s from a proxy does not end the recovery", async status => {
  const f = await open(); once(f.script, "status", fail(refused(503))); const real = f.script.status; let turn = 0;
  f.script.status = (...args) => { if (++turn === 2) throw refused(status); return real(...args); };
  await f.check(); while (await f.next()); expect(f.rights()).toEqual(OPEN);
});
it("hidden while the vault list is asked: goes on when the page is shown", async () => {
  const f = await open(); f.server.revision = 2; const real = f.script.vaults; let asked = 0;
  f.script.vaults = ({ signal } = {}) => ++asked === 1 ? fail(refused(503))() : asked === 2 ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(noReply("ERR_CANCELED")))) : real();
  await f.check(); expect(f.asked.at(-1)).toBe("vaults"); f.lifetime.setVisible(false); await f.idle(); const before = f.asked.length;
  expect([await f.next(), f.asked.length]).toEqual([false, before]); f.lifetime.setVisible(true); await f.idle(); while (await f.next()); expect(f.rights()).toEqual(OPEN);
});

// --- Answers -----------------------------------------------------------------

it("404 is an answer: the vault is gone, and nothing is asked again", async () => {
  const f = await open(); f.script.config = fail(refused(404)); await f.check();
  expect([f.rights(), f.asked, await f.next()]).toEqual([[true, null, false], ["status", "config"], false]);
});
it("503 for a vault that the list calls unavailable is an answer too", async () => {
  const f = await open(); f.server.vault = { ...f.server.vault, status: "unavailable", capabilities: none };
  f.script.config = fail(refused(503, { detail: "Vault unavailable: storage or services unavailable." })); await f.check();
  expect([f.rights(), f.asked, await f.next()]).toEqual([[true, null, false], ["status", "config", "vaults"], false]);
});
it("setup that became necessary meanwhile is taken from the next answer", async () => {
  const f = await open(), setup = fail(refused(503, { detail: "setup_required", code: "setup_required" })), { status } = f.script;
  f.script.vaults = setup; f.script.config = () => { f.script.status = () => ({ ...status(), setupRequired: true }); return setup(); };
  await f.check(); while (await f.next()); expect([f.rights(), f.app.session.snapshot().setupRequired]).toEqual([[true, null, false], true]);
});
it.each([
  ["the vault is not listed any more", f => { f.server.revision = 2; f.server.vault = null; }],
  ["its config is refused", f => { f.script.config = fail(refused(404)); }],
])("access withdrawn during the outage (%s): lost with the next answer, and nothing was shown before", async (_label, withdraw) => {
  const f = await open(); f.script.status = fail(refused(503)); await f.check(); await f.next(); expect(f.rights()).toEqual(AWAY);
  f.script.status = () => ({ ...instanceProjection(accountProjection()), layout: { mode: "named", revision: f.server.revision } }); withdraw(f);
  while (await f.next()); expect([f.rights(), f.shown.includes(true)]).toEqual([[true, null, false], false]);
});
it("a sign-in that ended during the outage leads to the sign-in page", async () => {
  const f = await open(); once(f.script, "config", fail(refused(503))); let turn = 0; const { status } = f.script;
  f.script.status = () => { if (++turn === 2) throw refused(401); return status(); };
  await f.check(); while (await f.next()); await vi.waitFor(() => expect(f.router.currentRoute.value.name).toBe("login"));
  expect([f.tokens.getStoredToken(), f.shown.includes(true)]).toEqual([null, false]);
});

// --- Asking ------------------------------------------------------------------

it("asks as long as there is no answer, one request at a time, and not while the page is hidden", async () => {
  const f = await open(), { config } = f.script; f.script.config = fail(refused(503)); await f.check();
  for (let turn = 0; turn < 20; turn++) { const before = f.asked.length; expect([f.timers.length, await f.next(), f.asked.length > before, f.rights()]).toEqual([1, true, true, AWAY]); }
  f.lifetime.setVisible(false); await f.idle(); const before = f.asked.length; expect([await f.next(), f.asked.length]).toEqual([false, before]);
  f.script.config = config; f.lifetime.setVisible(true); await f.idle(); while (await f.next());
  expect([f.rights(), f.asked.includes("two at a time")]).toEqual([OPEN, false]);
});
