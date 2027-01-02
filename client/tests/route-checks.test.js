// SPDX-License-Identifier: LGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createWebHistory, isNavigationFailure, NavigationFailureType } from "vue-router";
import { createClientRouter } from "../router.js";
import { createVaultState } from "../vaultState.js";
import { announceSavedAddress } from "../addressUpdates.js";
import { publishNoteRoute } from "../routeSettlement.js";
import { boundedMilestone } from "./helpers/bounded-milestone.js";
import { registerSessionParticipant } from "../sessionActions.js";
import { clearLastVault, writeLastVault } from "../vaultPreferenceScope.js";

const cleanups = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const lost = new Error("Network Error");
const capabilities = { canRead: true, canEdit: true, canManageVault: false };
const principal = { kind: "account", id: "alice", login: "alice" };
const view = { render() {} };

/** The real router and vault state; `answers.config` is the server's side of a page's check. */
async function fixture() {
  const asked = [], opened = [], refusedPages = [], checkFailed = vi.fn(), entries = ["a", "b"].map(name => ({ id: name.toUpperCase(), name, status: "active", capabilities }));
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
  const router = createClientRouter({ history, session: () => identity, vaults: () => vaults, checkFailed(error, to) { checkFailed(error); refusedPages.push(to.fullPath); }, setTitle() {}, publishFact: (_topic, { path }) => opened.push(path), routeTable: [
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
  return { router, vaults, session, asked, opened, answers, checkFailed, refusedPages, where, step };
}

const WAYS = [
  ["a link in the same vault", f => f.router.push("/b/Four"), "/b/Four"],
  ["another vault", f => f.router.push("/a/One"), "/a/One"],
  ["an account page", f => f.router.push("/_/account"), "/_/account"],
  ["the vault list", f => f.router.push("/?choose=1"), "/?choose=1"],
  ["an unknown vault", f => f.router.push("/c/Five"), "/c/Five"],
  ["Back", f => f.step(-1, "/b/Three"), "/a/Two"],
  ["two steps Back", f => f.step(-2, "/b/Three"), "/a/One"],
];
it.each(WAYS)("a lost check refuses %s, leaves page, address and history position, and reports it once", async (_label, go, page) => {
  const f = await fixture(), before = f.where();
  f.answers.config = f.answers.status = () => { throw lost; };
  const failure = await go(f);
  expect(isNavigationFailure(failure, NavigationFailureType.aborted)).toBe(true);
  expect(f.where()).toEqual(before);
  expect([f.checkFailed.mock.calls, f.refusedPages]).toEqual([[[lost]], [page]]);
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

// --- Unsaved work ------------------------------------------------------------

/** Unsaved text in the open note. Each question waits for `answer`. */
function unsaved(f) {
  const work = { dirty: true, questions: [], saves: 0 }, asked = [];
  const participant = registerSessionParticipant("note", {
    needsRouteSettlement: to => work.dirty && !to.fullPath.startsWith("/b/Three"), hasUnsavedChanges: () => work.dirty,
    requestDecision() { f.asked.push("question"); const question = Promise.withResolvers(); work.questions.push(question); asked.splice(0).forEach(resolve => resolve()); return question.promise; },
    save() { f.asked.push("save"); work.dirty = false; return true; }, discard() { f.asked.push("discard"); work.dirty = false; return true; },
  });
  cleanups.push(participant);
  work.question = () => work.questions.length ? Promise.resolve() : boundedMilestone(new Promise(resolve => asked.push(resolve)), "the question is asked");
  return work;
}
/** A history step that the router may never hear of, until the page has an answer about it. */
const travel = delta => window.history.go(delta);
const reported = f => vi.waitFor(() => expect(f.checkFailed).toHaveBeenCalled());
const CHECK = { "/b/Four": "config b", "/a/One": "config a", "/_/account": "status", "/?choose=1": "status", "/c/Five": "status", "/a/Two": "config a" };

it.each(WAYS)("with unsaved text and a lost check, %s asks nothing about it and changes nothing", async (_label, go, page) => {
  const f = await fixture(), before = f.where(), work = unsaved(f);
  f.answers.config = f.answers.status = () => { throw lost; };
  if (page.startsWith("/a/") && page !== "/a/One" || _label.includes("Back")) { travel(_label === "Back" ? -1 : -2); await reported(f); }
  else expect(await go(f)).toBeTruthy();
  expect([f.where(), work, f.asked, f.checkFailed.mock.calls, f.refusedPages]).toMatchObject([before, { dirty: true, questions: [] }, [CHECK[page]], [[lost]], [page]]);
});

it.each([["save", ["save"], "/a/One"], ["discard", ["discard"], "/a/One"], ["cancel", [], "/b/Three"]])("with an answered check the question comes as before: %s", async (choice, effect, end) => {
  const f = await fixture(), work = unsaved(f), going = f.router.push("/a/One");
  await work.question(); work.questions[0].resolve(choice); await going;
  expect([f.where()[0], f.asked, f.checkFailed.mock.calls]).toEqual([end, ["config a", "question", ...effect, ...(choice === "cancel" ? [] : ["config a"])], []]);
});
it("an answered check lets Back ask, and then travel", async () => {
  const f = await fixture(), work = unsaved(f), { promise: arrived, resolve } = Promise.withResolvers();
  f.router.afterEach((_to, _from, failure) => resolve(failure));
  travel(-1); await work.question(); work.questions[0].resolve("discard");
  expect(await boundedMilestone(arrived, "Back was replayed")).toBeUndefined();
  expect([f.where(), f.asked]).toEqual([["/a/Two", "/a/Two", 1, "A"], ["config a", "question", "discard", "config a"]]);
});
it("an ended sign-in is left to the route's own check, after the question", async () => {
  const f = await fixture(), work = unsaved(f), refusal = Object.assign(new Error("ended"), { response: { status: 401 } });
  f.answers.config = () => { throw refusal; };
  void f.router.push("/b/Four"); await work.question();
  expect([f.asked, f.checkFailed.mock.calls]).toEqual([["config b", "question"], []]);
  work.questions[0].resolve("cancel");
});
it("without unsaved work another vault is asked once", async () => {
  const f = await fixture();
  expect(await f.router.push("/a/One")).toBeUndefined();
  expect(f.asked).toEqual(["config a"]);
});

/** The first check hangs; what comes next is answered. */
function hang(f) {
  const { config } = f.answers, entered = Promise.withResolvers(), held = Promise.withResolvers();
  let first = true;
  f.answers.config = target => { if (!first) return config(target); first = false; entered.resolve(); return held.promise; };
  return { entered: () => boundedMilestone(entered.promise, "the first check was sent"), fail: () => held.reject(lost), answer: () => held.resolve({}) };
}
const GO = { link: f => void f.router.push("/b/Four"), Back: () => travel(-1) };
it.each([["link", "link"], ["Back", "link"], ["link", "Back"], ["Back", "Back"]].flatMap(pair => [[...pair, "fail"], [...pair, "answer"]]))("while the check of a %s hangs, a newer %s replaces it, and its late reply (%s) changes nothing", async (older, newer, late) => {
  const f = await fixture(), work = unsaved(f), first = hang(f);
  GO[older](f); await first.entered();
  if (newer === "link") void f.router.push("/a/One"); else travel(-2);
  await work.question(); const asked = [...f.asked];
  first[late](); await new Promise(resolve => setTimeout(resolve));
  expect([f.asked, work.questions.length, f.checkFailed.mock.calls]).toEqual([asked, 1, []]);
  const { promise: arrived, resolve } = Promise.withResolvers(); f.router.afterEach((_to, _from, failure) => { if (!failure) resolve(); });
  work.questions[0].resolve("discard"); await boundedMilestone(arrived, "the newer page opened");
  expect(f.where()[0]).toBe("/a/One");
});
it("a changed editor mode replaces a Back whose check hangs", async () => {
  const f = await fixture(), work = unsaved(f), first = hang(f);
  travel(-1); await first.entered();
  await publishNoteRoute(f.router, "/b/Three#edit", true);
  first.answer(); await new Promise(resolve => setTimeout(resolve));
  expect([f.router.currentRoute.value.fullPath, f.where()[2], work.questions.length]).toEqual(["/b/Three#edit", 3, 0]);
});
it("a changed editor mode replaces a link whose check hangs", async () => {
  const f = await fixture(), work = unsaved(f), first = hang(f), going = f.router.push("/a/One");
  await first.entered();
  await publishNoteRoute(f.router, "/b/Three#edit", true);
  first.fail();
  expect(await going).toMatchObject({ departureCancelled: true });
  expect([f.router.currentRoute.value.fullPath, work.questions.length, f.checkFailed.mock.calls]).toEqual(["/b/Three#edit", 0, []]);
});
it("a caret move while the check hangs keeps the navigation and its question", async () => {
  const f = await fixture(), work = unsaved(f), first = hang(f);
  const going = f.router.push("/a/One"); await first.entered();
  await publishNoteRoute(f.router, "/b/Three#source:L2", false);
  first.answer(); await work.question(); work.questions[0].resolve("discard"); await going;
  expect(f.where()[0]).toBe("/a/One");
});
it("while the question is open, another link is cancelled", async () => {
  const f = await fixture(), work = unsaved(f), going = f.router.push("/a/One");
  await work.question();
  expect(await f.router.push("/b/Four")).toMatchObject({ departureCancelled: true });
  work.questions[0].resolve("cancel"); await going;
  expect([f.where()[0], work.questions.length, f.asked]).toEqual(["/b/Three", 1, ["config a", "question"]]);
});
