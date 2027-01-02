// SPDX-License-Identifier: LGPL-3.0-only
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTick, reactive, ref, watch } from "vue";
import { flushPromises } from "@vue/test-utils";
import { accountProjection } from "./helpers/account-projection.js";
import { blocked, canLeave, createSettingsDepartures, departureNotice, KEPT, PROCEED, runDeparture } from "../settingsDeparture.js";
import { createAccountSettingsState } from "../accountSettingsState.js";
import { createDriverSettings } from "../driverSettingsController.js";
import { createIdentityAccessSettingsState } from "../identityAccessSettingsState.js";
import { createIdentitySettingsControllers } from "../identitySettings.js";
import { createPluginInventoryController } from "../pluginInventoryController.js";
import { createPluginSourcesController } from "../pluginSourcesController.js";
import { createSettingsPageState } from "../settingsPageState.js";
import { createSettingsSession } from "../settingsSession.js";
import { identitySessionKey } from "../appSessionPolicy.js";
import { registerSessionParticipant, resolveParticipants } from "../sessionActions.js";
import * as api from "../api.js";

vi.mock("../pluginRuntime.js", async () => {
  const { ref } = await import("vue");
  return { pluginCatalog: ref(null), refreshPluginRuntimeCatalog: vi.fn(async () => ({ status: "error" })),
    capturePluginCatalogOwnership: vi.fn(() => ({ current: () => true })), acknowledgePluginPolicy: vi.fn() };
});
vi.mock("../api.js", () => Object.fromEntries(["brandAssetUrl", "getConfig", "postBrand", "getTree", "getPluginSettings", "putPluginSettings", "putPluginEnabled", "putPluginPolicy", "postPluginReview", "postPluginInstall", "postPluginAccept",
  "getPluginPermissions", "putPluginPermissions", "getPluginPermissionRequests", "decidePluginPermissionRequest", "getOwnAccount", "patchOwnAccount", "postAccountTotpEnrolment",
  "getIdentityAccess", "putIdentityAccess", "getIdentityAccessOutcome", "postIdentityAccount", "getIdentityAccountOutcome", "getDrivers", "postDriver", "putDriver", "deleteDriver",
  "putDriverSecret", "deleteDriverSecret", "syncDriver", "decideDriver"].map(name => [name, vi.fn()])));

const closes = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); vi.useRealTimers(); vi.resetAllMocks(); });
const lost = () => Error("Network Error");
const refused = () => Object.assign(Error("refused"), { response: { status: 409, data: { detail: "changed elsewhere" } } });
const probe = { id: "plugin:probe:preferences", owner: "probe", pageId: "preferences", group: "plugin", kind: "plugin-page", available: true, label: "Preferences",
  plugin: { id: "probe", name: "Probe" }, descriptor: { fields: [{ key: "message", label: "Message", type: "text", default: "" }] } };
const probePage = { id: probe.id, label: "Probe" }, syncPage = { id: "core:sync", label: "Sync" }, pluginsPage = { id: "core:plugins", label: "Plugins" };
const accessPage = { id: "core:access", label: "Access" }, accountPage = { id: "core:account", label: "Account" };
const core = (id, group = "vault") => ({ id: `core:${id}`, owner: "core", group, label: id, kind: group === "browser" ? "browser-pref" : id });
const actionLabels = { check: "Check again", page: "Go to page" };
const notice = (title, message, action, leaveLabel = "") => ({ title, message, action, actionLabel: actionLabels[action] ?? "", leaveLabel, checking: false });
const mayBeSaved = label => `It is not known whether your change to ${label} was saved. If you close anyway, it may or may not have been saved, and that page will still offer to check.`;
const unknownAccess = blocked("unconfirmed", accessPage, { note: "This decides who can use the vault, so it has to be checked first." });
const closeTitle = "Settings can't close yet";

function pageState(options = {}) {
  const registry = { find: id => id === probe.id ? probe : null, commit: vi.fn(), read: vi.fn(async () => ({ values: { message: "old" }, revision: 1 })) };
  const confirm = vi.fn(async () => "cancel"), controller = createSettingsPageState({ registry, confirm, ...options });
  closes.push(controller.dispose);
  return { controller, registry, confirm, leave: decision => controller.resolveDeparture([probe.id], "leaving", decision),
    async type(value) { await controller.load(probe.id); controller.edit(probe.id, "message", value); } };
}
function drivers(options = {}) {
  const instance = { id: "home", label: "Home", plugin: "s", revision: 1, enabled: true, settings: { url: "old" }, secrets: [], status: "idle", attention: null, lastSync: null, nextRetry: null,
    declaration: { settings: [{ key: "url", label: "URL", type: "text", default: "" }], secrets: [], capabilities: {} } };
  const read = vi.fn(async () => structuredClone({ revision: 1, plugins: [{ id: "s", name: "S" }], notice: null, instances: [instance] }));
  const confirm = vi.fn(async () => "cancel"), update = vi.fn(), sync = vi.fn();
  const controller = createDriverSettings({ read, update, sync, confirm, subscribe: () => () => {}, acquireChanges: () => () => {}, unload: { set() {}, dispose() {} }, ...options });
  closes.push(controller.dispose);
  return { controller, read, update, sync, confirm, async open() { controller.activate(); await flushPromises(); } };
}
function inventory(options = {}) {
  const catalog = { policy: { revision: 0, signature: "p" }, plugins: [{ id: "probe" }] };
  const writePolicy = vi.fn(), refreshCatalog = vi.fn(async () => ({ status: "accepted", catalog })), confirm = vi.fn(async () => "cancel");
  const controller = createPluginInventoryController({ getCatalog: () => catalog, getSession: () => "s", writable: () => true, captureOwner: () => ({ current: () => true }),
    acknowledge() {}, writeEnabled: vi.fn(), writePolicy, refreshCatalog, confirm, ...options });
  closes.push(controller.dispose);
  return { controller, catalog, writePolicy, refreshCatalog, confirm };
}
const noAddresses = { network: [], imports: [] };
const journal = { id: "journal", name: "Journal", source: "official", version: "1.1.0", fingerprint: "f1" }, offer = { id: "journal", name: "Journal", version: "1.1.0", fingerprint: "f1" };
const versionReview = { ...journal, author: "A", description: "D", commit: "c", runs: null, enabled: false, more: [], connections: [], expected: "1.1.0", accepted: null, shown: { allowNetwork: false, ...noAddresses },
  facts: { filesRead: [], filesWritten: [], blocks: [], hears: [] }, policy: { revision: 0, signature: "p" } };
const versionReply = { accepted: true, allowed: noAddresses, dropped: noAddresses, policy: { revision: 1, signature: "n" } };
const withSources = catalog => ({ ...catalog, storage: "ready", sources: [{ id: "official", usable: true }], notAccepted: [journal] });
function versions(options = {}) {
  const catalog = withSources({ policy: { revision: 0, signature: "p" }, plugins: [] }), accept = vi.fn(async () => versionReply);
  const controller = createPluginSourcesController({ readReview: async () => versionReview, accept, getCatalog: () => catalog, getSession: () => "s", writable: () => true,
    captureOwner: () => ({ current: () => true }), acknowledge() {}, refreshCatalog: async () => ({ status: "accepted", catalog }), ...options });
  closes.push(controller.dispose);
  return { controller, accept };
}
const accessView = () => ({ revision: 1, signature: "s", everybody: "view", grants: { alice: "admin", sam: "edit" }, named: [], declaredAdmin: null });
function identity({ access = {}, account = {}, confirmDeparture = vi.fn(async () => "discard") } = {}) {
  const config = ref({ ...accountProjection({ login: "alice" }), accountId: "alice" }), token = ref("token");
  const io = { read: vi.fn(async () => accessView()), write: vi.fn(), createAccount: vi.fn(), readCreation: vi.fn(), readStatus: vi.fn(), timeoutMs: 20, ...access };
  const accountIO = { read: vi.fn(async () => ({ id: "alice", login: "alice", credentialRevision: 0, totpEnabled: false })), write: vi.fn(), timeoutMs: 20, ...account };
  const session = { key: () => identitySessionKey(config.value), snapshot: () => config.value, tokens: { getStoredToken: () => token.value, clearStoredToken() { token.value = null; } },
    refresh: vi.fn(async () => true), invalidate() {}, logout() {}, beginCredentialHandoff: () => () => {} };
  const controllers = createIdentitySettingsControllers({ session, access: io, account: accountIO, navigate() {}, toast: { add() {} }, confirmDeparture, resolve: async () => "proceed" });
  closes.push(controllers.dispose);
  return { controllers, config, token, access: io, account: accountIO, confirmDeparture };
}
async function settings(options = {}) {
  const config = reactive({ ...accountProjection(), brand: { name: "Brand" } }), visible = ref(true);
  const pages = ref([core("appearance", "browser"), core("branding"), core("plugins"), core("sync"), core("access"), probe]);
  const registry = { find: id => pages.value.find(page => page.id === id), commit: vi.fn(), read: vi.fn(async () => ({ values: { message: "old" }, revision: 1 })) };
  const onCreateVault = vi.fn(), onSelectVault = vi.fn();
  const session = createSettingsSession({ config: () => config, writable: () => true, applyBrand() {}, isVisible: () => visible.value, setVisible: value => { visible.value = value; }, focus() {},
    catalog: ref({ plugins: [{ id: "probe", name: "Probe", enabled: true, runtime: { server: "s.js" } }], policy: { revision: 0, signature: "p", effectiveAutoEnable: true } }),
    pages, registry, registerParticipant: () => () => {}, canCreateVault: () => true, onCreateVault, onSelectVault, ...options });
  closes.push(session.dispose);
  return { session, config, visible, pages, registry, onCreateVault, onSelectVault, shown: () => session.state.departureNotice };
}
async function lostCreation(f) {
  const { access } = f.controllers; f.access.createAccount.mockRejectedValueOnce(lost()); f.access.readCreation.mockRejectedValue(lost());
  await access.load(); await access.openDialog("create"); access.setField("login", "jordan"); access.setField("temporaryPassword", "temporary"); await access.submitDialog();
}
async function decide(f, leaving, decision) {
  await vi.waitFor(() => expect(f.session.state.departureVisible).toBe(true));
  f.session.decideDeparture(decision);
  return await leaving;
}
const permissionView = { pluginId: "probe", revision: 1, signature: "s", requestSourceKey: "k", requestSourceRevision: 1, source: { key: "k", revision: 1 },
  allowNetwork: false, approvedNetwork: [], approvedImports: [], rows: [], pendingRequests: [] };
async function permissionChoice(f) {
  api.getPluginPermissions.mockResolvedValue(permissionView); api.getPluginPermissionRequests.mockResolvedValue([]);
  await f.session.permissions.load("probe"); await f.session.selectPage("core:plugins");
}

describe("one place reads every departure outcome", () => {
  it("runs the steps in order and stops at the first that does not proceed", async () => {
    const order = [], step = (name, outcome) => ({ resolve: async reason => { order.push([name, reason]); return outcome; } });
    const stop = blocked("busy", syncPage);
    expect(await runDeparture([step("a", PROCEED), step("b", stop), step("c", PROCEED)], "leaving")).toEqual({ outcome: stop, check: undefined, leaveUnconfirmed: undefined });
    expect(order).toEqual([["a", "leaving"], ["b", "leaving"]]);
  });
  it.each([[true], [false], [undefined], [{}], [{ status: "blocked", reason: "because" }]])("a step answering %j is a programming error", async answer => {
    await expect(runDeparture([{ resolve: async () => answer }], "leaving")).rejects.toThrow("A departure step must return an outcome");
    expect(() => canLeave(answer)).toThrow("A departure step must return an outcome");
  });
  it("an unknown reason cannot be built", () => {
    expect(() => blocked("because", syncPage)).toThrow("Unknown departure reason: because");
  });
  it.each([
    [blocked("unconfirmed", syncPage), "closing Settings", closeTitle, "It is not known whether your change to Sync was saved.", "check"],
    [unknownAccess, "closing Settings", closeTitle, "It is not known whether your change to Access was saved. This decides who can use the vault, so it has to be checked first.", "check"],
    [blocked("unconfirmed", syncPage, { saved: true }), "changing pages", "This page can't be left yet", "Your change to Sync was saved, but the result could not be read yet.", "check"],
    [blocked("busy", syncPage), "creating a vault", "A vault can't be created yet", "Your change to Sync is still being saved or checked.", "check"],
    [blocked("failed", syncPage), "switching vaults", "The vault can't be switched yet", "Your change to Sync was not saved. Go to Sync to see why.", "page"],
    [blocked("failed", { id: "here", label: "Here" }), "reloading", "This page can't be reloaded yet", "Your change to Here was not saved. See the message on this page.", null],
    [blocked("changed", syncPage, { edits: "kept" }), "collapsing plugin permissions", "These permissions can't be closed yet", "Your account, access or vault changed in the meantime. Your edits to Sync are kept.", null],
    [blocked("changed", syncPage, { edits: "lost" }), "closing Settings", closeTitle, "Your account, access or vault changed in the meantime. Your edits to Sync could not be kept.", null],
    [blocked("changed"), "closing Settings", closeTitle, "Your account, access or vault changed in the meantime.", null],
  ])("%j while %s", (outcome, reason, title, message, action) => {
    expect(departureNotice(outcome, reason, "here")).toEqual({ title, message, action, actionLabel: actionLabels[action] ?? "", leaveLabel: "" });
  });
  it("Check again runs the page's check once, then leaves; Stay here cancels both", async () => {
    let outcome = blocked("unconfirmed", syncPage);
    const held = Promise.withResolvers(), check = vi.fn(() => held.promise), commit = vi.fn();
    const departures = createSettingsDepartures({ currentPageId: () => "here", showPage: vi.fn() });
    const departure = { reason: "closing Settings", steps: () => [{ resolve: async () => outcome, check }], commit };
    expect(await departures.leave(departure)).toBe(false);
    const first = departures.act();
    expect([await departures.act(), departures.notice.value.checking]).toEqual([false, true]);
    departures.stay(); outcome = PROCEED; held.resolve();
    expect([await first, commit.mock.calls, departures.notice.value]).toEqual([false, [], null]);
    outcome = blocked("unconfirmed", syncPage); await departures.leave(departure); outcome = PROCEED;
    expect([await departures.act(), commit.mock.calls, check.mock.calls]).toEqual([true, [[]], [[syncPage], [syncPage]]]);
  });
});

describe("no controller answers with a boolean", () => {
  const clean = { pages: () => pageState(), drivers: () => drivers(), inventory: () => inventory(), versions: () => versions(), identity: () => ({ controller: identity().controllers }),
    access: () => ({ controller: createIdentityAccessSettingsState({ token: () => "t", canManage: () => true, read: async () => accessView() }) }) };
  it.each(Object.keys(clean))("%s with nothing to resolve", async name => {
    const { controller } = clean[name]();
    if (name === "access") closes.push(controller.dispose);
    expect(await (name === "pages" ? controller.resolveDeparture([], "leaving") : controller.resolveDeparture("leaving"))).toEqual(PROCEED);
  });
  it.each([["cancel", KEPT], ["discard", PROCEED]])("%s with unsaved edits in each of them", async (choice, outcome) => {
    const confirm = async () => choice, results = [];
    const pages = pageState({ confirm }); await pages.type("draft"); results.push(await pages.leave());
    const sync = drivers({ confirm }); await sync.open(); sync.controller.edit("home", "url", "draft"); results.push(await sync.controller.resolveDeparture("leaving"));
    const plugins = inventory({ confirm, writePolicy: vi.fn().mockRejectedValue({ response: { data: { code: "policy_pinned" } } }) });
    // An open review has only ticks, which are not saved work: nothing is asked.
    const reviewing = versions(); await reviewing.controller.openReview(offer); expect([await reviewing.controller.resolveDeparture(), reviewing.controller.snapshot().step.name, reviewing.accept.mock.calls]).toEqual([PROCEED, "idle", []]);
    await plugins.controller.setAutoEnable(false); results.push(await plugins.controller.resolveDeparture("leaving"));
    const account = identity({ confirmDeparture: confirm }); account.controllers.account.setField("newPassword", "draft"); results.push(await account.controllers.resolveDeparture("leaving"));
    const access = identity({ confirmDeparture: confirm }); await access.controllers.access.load(); access.controllers.access.setLevel("sam", "view"); results.push(await access.controllers.resolveDeparture("leaving"));
    expect(results).toEqual(Array(5).fill(outcome));
    // Permissions and Branding live in the session, where `leave` rejects a boolean.
    const f = await settings(); await permissionChoice(f);
    api.putPluginPermissions.mockRejectedValue(refused()); await f.session.permissions.setMaster("probe", true);
    expect(await decide(f, f.session.requestClose(), choice)).toBe(choice === "discard");
    const branding = await settings(); await branding.session.selectPage("core:branding"); branding.session.core.editBrand("name", "Draft");
    expect(await decide(branding, branding.session.requestClose(), choice)).toBe(choice === "discard");
  });
});

describe("every row of the silent refusals", () => {
  it("row 1: a lost save is unconfirmed, and a running check is waited for", async () => {
    const f = pageState(); f.registry.commit.mockRejectedValue(lost()); await f.type("sent"); await f.controller.commit(probe.id);
    expect(await f.leave()).toEqual(blocked("unconfirmed", probePage));
    const read = Promise.withResolvers(); f.registry.read.mockReturnValueOnce(read.promise);
    const checking = f.controller.retry(probe.id), leaving = f.leave();
    read.resolve({ values: { message: "sent" }, revision: 2 });
    expect([await leaving, await checking, f.confirm.mock.calls]).toEqual([PROCEED, true, []]);
  });
  it("row 1: a check that finds the write missing sends it again, and leaving waits for that too", async () => {
    const f = pageState(); f.registry.commit.mockRejectedValueOnce(lost()); await f.type("sent"); await f.controller.commit(probe.id);
    const write = Promise.withResolvers(); f.registry.commit.mockReturnValueOnce(write.promise);
    const checking = f.controller.retry(probe.id), leaving = f.leave();
    await vi.waitFor(() => expect(f.registry.commit).toHaveBeenCalledTimes(2));
    write.resolve({ values: { message: "sent" }, revision: 2 });
    expect([await leaving, await checking]).toEqual([PROCEED, true]);
  });
  it("row 1: after a session refresh whose read failed, the notice's check finishes and a page's Retry only reads", async () => {
    const session = ref("before"), f = pageState({ getSession: () => session.value, getRecoveryScope: () => "same", isGuest: () => false });
    const unread = async () => {
      f.registry.read.mockResolvedValue({ values: { message: "old" }, revision: 1 }); f.registry.commit.mockReset().mockRejectedValueOnce(lost()).mockResolvedValue({ values: { message: "sent" }, revision: 2 });
      await f.type("sent"); await f.controller.commit(probe.id); f.registry.read.mockRejectedValueOnce(lost());
      session.value += "+"; await f.controller.load(probe.id); expect(f.controller.snapshot(probe.id)).toMatchObject({ loaded: false, uncertain: null });
    };
    const after = async check => [await f.controller[check](probe.id), !!f.controller.snapshot(probe.id).uncertain, f.registry.commit.mock.calls.length];
    await unread(); expect(await after("retry")).toEqual([true, true, 1]);
    expect(await after("checkUnconfirmed")).toEqual([true, false, 2]);
    await unread(); expect(await after("checkUnconfirmed")).toEqual([true, false, 2]);
    await unread(); f.registry.read.mockRejectedValueOnce(lost()); expect(await after("checkUnconfirmed")).toEqual([false, false, 1]);
  });
  it.each(["retry", "load"])("row 1: the notice's check goes on after a page %s that is still running", async running => {
    const session = ref("before"), f = pageState({ getSession: () => session.value, getRecoveryScope: () => "same", isGuest: () => false });
    f.registry.commit.mockRejectedValueOnce(lost()).mockResolvedValue({ values: { message: "sent" }, revision: 2 });
    await f.type("sent"); await f.controller.commit(probe.id); f.registry.read.mockRejectedValueOnce(lost()); session.value = "after"; await f.controller.load(probe.id);
    const read = Promise.withResolvers(); f.registry.read.mockReturnValueOnce(read.promise);
    const reading = f.controller[running](probe.id), checking = f.controller.checkUnconfirmed(probe.id), leaving = f.leave();
    read.resolve({ values: { message: "old" }, revision: 1 }); await reading;
    expect([await checking, await leaving, !!f.controller.snapshot(probe.id).uncertain, f.registry.commit.mock.calls.length]).toEqual([true, PROCEED, false, 2]);
  });
  it("row 2: a save still running after the wait is busy", async () => {
    vi.useFakeTimers(); const f = pageState(), wire = Promise.withResolvers(); f.registry.commit.mockReturnValue(wire.promise);
    await f.type("sent"); void f.controller.commit(probe.id); const leaving = f.leave();
    await vi.advanceTimersByTimeAsync(10_002);
    expect(await leaving).toEqual(blocked("busy", probePage));
    wire.resolve({ values: { message: "sent" }, revision: 2 }); await vi.advanceTimersByTimeAsync(0);
    expect(await f.leave()).toEqual(PROCEED);
  });
  it.each([["kept", "same", "discard"], ["lost", null, "discard"], ["lost", null, "cancel"]])("row 3: a new context says the edits are %s (scope %s, %s)", async (edits, after, choice) => {
    const session = ref("before"), scope = ref("same"), answer = Promise.withResolvers();
    const f = pageState({ getSession: () => session.value, getRecoveryScope: () => scope.value, isGuest: () => false, confirm: () => answer.promise });
    await f.type("typed"); const leaving = f.leave();
    session.value = "after"; scope.value = after; answer.resolve(choice);
    expect(await leaving).toEqual(blocked("changed", probePage, { edits }));
    if (edits === "kept") expect((await f.controller.load(probe.id)).drafts).toEqual({ message: "typed" });
  });
  it("row 4: a save chosen in the dialog can be refused or lost", async () => {
    const f = pageState(); f.registry.commit.mockRejectedValueOnce(refused()); await f.type("sent");
    expect(await f.leave("save")).toEqual(blocked("failed", probePage));
    const g = pageState(); g.registry.commit.mockRejectedValueOnce(lost()); await g.type("sent");
    expect(await g.leave("save")).toEqual(blocked("unconfirmed", probePage));
  });
  it("row 5: a lost sync action is unconfirmed until its check answers", async () => {
    const f = drivers(); await f.open(); f.sync.mockRejectedValue(lost()); await f.controller.syncNow("home"); await flushPromises();
    expect(await f.controller.resolveDeparture("leaving")).toEqual(blocked("unconfirmed", syncPage));
    const read = Promise.withResolvers(); f.read.mockReturnValueOnce(read.promise);
    const review = f.controller.review(), leaving = f.controller.resolveDeparture("leaving"); read.resolve(await drivers().read());
    expect([await review, await leaving]).toEqual([true, PROCEED]);
  });
  it("row 5: a slow sync action is busy, and a refused one can be discarded", async () => {
    vi.useFakeTimers(); const f = drivers(); f.controller.activate(); await vi.advanceTimersByTimeAsync(0);
    const wire = Promise.withResolvers(); f.sync.mockReturnValueOnce(wire.promise);
    const syncing = f.controller.syncNow("home"), leaving = f.controller.resolveDeparture("leaving"); await vi.advanceTimersByTimeAsync(5001);
    expect([await syncing, await leaving]).toEqual([false, blocked("busy", syncPage)]);
    wire.reject(refused()); await vi.advanceTimersByTimeAsync(0); await f.controller.review();
    f.sync.mockRejectedValueOnce(refused()); await f.controller.syncNow("home"); await vi.advanceTimersByTimeAsync(0);
    expect(await f.controller.resolveDeparture("leaving")).toEqual(KEPT);
    f.confirm.mockResolvedValue("discard");
    expect([await f.controller.resolveDeparture("leaving"), f.controller.hasWork()]).toEqual([PROCEED, false]);
  });
  it("row 5: Discard after a refused save drops the edits it refused", async () => {
    const f = drivers({ confirm: async () => "discard" }); await f.open(); f.controller.edit("home", "url", "typed"); f.update.mockRejectedValueOnce(refused()); await f.controller.save("home"); await flushPromises();
    expect([await f.controller.resolveDeparture("leaving"), f.controller.hasWork(), f.controller.state.instances[0].dirty]).toEqual([PROCEED, false, false]);
  });
  it("row 6: a refused sync save failed; a saved one leaves without its fresh read", async () => {
    const f = drivers(); await f.open(); f.controller.edit("home", "url", "typed"); f.update.mockRejectedValueOnce(refused());
    expect(await f.controller.resolveDeparture("leaving", "save")).toEqual(blocked("failed", syncPage));
    const g = drivers(); await g.open(); g.controller.edit("home", "url", "typed");
    g.update.mockResolvedValue({ id: "home", revision: 2 }); g.read.mockRejectedValue(lost());
    expect(await g.controller.resolveDeparture("leaving", "save")).toEqual(PROCEED);
  });
  it.each(["setAutoEnable", "setAutoUpdate"])("row 7: a lost plugin switch is unconfirmed, a slow one busy, a refused one can be discarded: %s", async set => {
    const f = inventory(); f.writePolicy.mockRejectedValueOnce(lost()); await f.controller[set](false);
    expect(await f.controller.resolveDeparture("leaving")).toEqual(blocked("unconfirmed", pluginsPage));
    const read = Promise.withResolvers(); f.refreshCatalog.mockReturnValueOnce(read.promise);
    const review = f.controller.review(), leaving = f.controller.resolveDeparture("leaving"); read.resolve({ status: "accepted", catalog: f.catalog });
    expect([await review, await leaving]).toEqual([true, KEPT]);
    vi.useFakeTimers(); const slow = inventory(), wire = Promise.withResolvers(); slow.writePolicy.mockReturnValueOnce(wire.promise);
    void slow.controller[set](false); const waiting = slow.controller.resolveDeparture("leaving"); await vi.advanceTimersByTimeAsync(10_002);
    expect(await waiting).toEqual(blocked("busy", pluginsPage)); wire.reject(lost());
    const no = inventory({ confirm: async () => "discard" }); no.writePolicy.mockRejectedValueOnce({ response: { data: { code: "policy_pinned" } } }); await no.controller[set](false);
    expect([await no.controller.resolveDeparture("leaving"), no.controller.hasWork()]).toEqual([PROCEED, false]);
  });
  it.each(["setAutoEnable", "setAutoUpdate"])("row 7: a saved switch whose result was not read says that it was saved: %s", async set => {
    const f = inventory(); f.writePolicy.mockResolvedValueOnce({ policy: { revision: 1, signature: "n" } }); f.refreshCatalog.mockResolvedValueOnce({ status: "error" });
    await f.controller[set](false);
    expect(await f.controller.resolveDeparture("leaving")).toEqual(blocked("unconfirmed", pluginsPage, { saved: true }));
  });
  it("row 8: a permission write that ends unknown while leaving waits is unconfirmed until a check answers", async () => {
    const f = await settings(); await permissionChoice(f); const wire = Promise.withResolvers(); api.putPluginPermissions.mockReturnValueOnce(wire.promise); api.getPluginPermissions.mockRejectedValue(lost());
    const saving = f.session.permissions.setMaster("probe", true); await flushPromises();
    const leaving = f.session.requestClose(); wire.reject(lost());
    expect([await leaving, await saving, f.shown()]).toEqual([false, false, notice(closeTitle, mayBeSaved("Permissions for Probe"), "check", "Close anyway")]);
    api.getPluginPermissions.mockResolvedValue(permissionView);
    expect([await decide(f, f.session.actOnDepartureNotice(), "cancel"), f.visible.value, f.shown()]).toEqual([false, true, null]);
  });
  it("row 8: a permission write still running after the wait is busy", async () => {
    vi.useFakeTimers(); const f = await settings(); await permissionChoice(f); const wire = Promise.withResolvers(); api.putPluginPermissions.mockReturnValueOnce(wire.promise);
    void f.session.permissions.setMaster("probe", true); await vi.advanceTimersByTimeAsync(0);
    const leaving = f.session.requestClose(); await vi.advanceTimersByTimeAsync(10_001);
    expect([await leaving, f.shown()]).toEqual([false, notice(closeTitle, "Your change to Permissions for Probe is still being saved or checked.", "check")]);
    wire.reject(lost()); await vi.advanceTimersByTimeAsync(0);
  });
  it("row 8: a new session keeps a permission choice and says that request choices are lost", async () => {
    const g = await settings(); await permissionChoice(g);
    g.session.permissions.editRequest({ id: "r", pluginId: "probe", source: permissionView.source, scopes: [] }, { allowNetwork: true });
    const closing = g.session.requestClose(); await vi.waitFor(() => expect(g.session.state.departureVisible).toBe(true));
    g.config.sessionGeneration = "next"; await nextTick(); g.session.decideDeparture("cancel");
    expect([await closing, g.shown()]).toEqual([false, notice(closeTitle, "Your account, access or vault changed in the meantime. Your edits to Permissions for Probe could not be kept.", null)]);
    const f = await settings(); await permissionChoice(f); api.putPluginPermissions.mockRejectedValue(refused()); await f.session.permissions.setMaster("probe", true);
    const leaving = f.session.requestClose(); await vi.waitFor(() => expect(f.session.state.departureVisible).toBe(true));
    f.config.sessionGeneration = "next"; await nextTick(); f.session.decideDeparture("cancel");
    expect([await leaving, f.shown()]).toEqual([false, notice(closeTitle, "Your account, access or vault changed in the meantime. Your edits to Permissions for Probe are kept.", null)]);
  });
  it("row 9: Discard drops an unknown permission choice once a check has answered", async () => {
    const f = await settings(); await permissionChoice(f); api.putPluginPermissions.mockRejectedValue(lost()); api.getPluginPermissions.mockRejectedValue(lost());
    await f.session.permissions.setMaster("probe", true);
    expect([f.session.permissions.discard("probe"), f.session.permissions.snapshot("probe")]).toEqual([false, expect.objectContaining({ unknown: true, readBack: false })]);
    api.getPluginPermissions.mockResolvedValue(permissionView); await f.session.permissions.review("probe");
    expect([await decide(f, f.session.requestClose(), "discard"), f.visible.value, f.session.permissions.snapshot("probe").draft]).toEqual([true, false, null]);
  });
  it("row 10: a lost branding save is unconfirmed; a running check is waited for", async () => {
    const f = await settings(); await f.session.selectPage("core:branding"); api.postBrand.mockRejectedValue(lost());
    f.session.core.editBrand("name", "New"); await f.session.core.saveBrand();
    expect([await f.session.requestClose(), f.shown()]).toEqual([false, notice(closeTitle, mayBeSaved("Branding"), "check", "Close anyway")]);
    const read = Promise.withResolvers(); api.getConfig.mockReturnValueOnce(read.promise);
    const review = f.session.core.reviewBrand(), leaving = f.session.requestClose(); read.resolve({ brand: { name: "New" } });
    expect([await review, await leaving, f.visible.value]).toEqual([true, true, false]);
  });
  it("row 11: a refused branding save failed, a changed vault keeps the draft", async () => {
    const f = await settings(); await f.session.selectPage("core:branding"); f.session.core.editBrand("name", "New");
    api.postBrand.mockRejectedValue(lost());
    expect([await decide(f, f.session.requestClose(), "save"), f.shown()]).toEqual([false, notice(closeTitle, mayBeSaved("Branding"), "check", "Close anyway")]);
    const g = await settings(); await g.session.selectPage("core:branding"); g.session.core.editBrand("name", "Typed");
    const leaving = g.session.requestClose(); await vi.waitFor(() => expect(g.session.state.departureVisible).toBe(true));
    g.config.vaultId = "other"; g.session.decideDeparture("save");
    expect([await leaving, g.shown()]).toEqual([false, notice(closeTitle, "Your account, access or vault changed in the meantime. Your edits to Branding are kept.", null)]);
    g.config.vaultId = accountProjection().vaultId; expect(g.session.core.brandSnapshot().name).toBe("Typed");
  });
  it("row 12: an access save still running is busy, a lost one unconfirmed without a way to discard it", async () => {
    vi.useFakeTimers(); const f = identity(), wire = Promise.withResolvers(), { access } = f.controllers; f.access.write.mockReturnValueOnce(wire.promise);
    await access.load(); access.setLevel("sam", "view"); void access.requestCommit(); await vi.advanceTimersByTimeAsync(0);
    const leaving = f.controllers.resolveDeparture("leaving"); await vi.advanceTimersByTimeAsync(41);
    expect(await leaving).toEqual(blocked("busy", accessPage));
    wire.reject(lost()); await vi.advanceTimersByTimeAsync(0);
    expect([await f.controllers.resolveDeparture("leaving"), f.confirmDeparture.mock.calls]).toEqual([unknownAccess, []]);
  });
  it("row 12: once the server answers that it cannot confirm the access save, Discard is offered and works", async () => {
    const f = identity(), { access } = f.controllers; f.access.write.mockRejectedValueOnce(lost()); await access.load(); access.setLevel("sam", "view"); await access.requestCommit();
    f.access.readStatus.mockResolvedValue({ matched: false }); await f.controllers.check();
    expect([await f.controllers.resolveDeparture("leaving"), access.state.grants.sam, f.confirmDeparture.mock.calls.length]).toEqual([PROCEED, "edit", 1]);
  });
  it("row 12: an unresolved account creation keeps its operation ID against every decision until the server answers a check", async () => {
    const f = identity(), { access } = f.controllers, unsettled = { committed: false, settled: false }; await lostCreation(f);
    const [{ operationId }] = f.access.createAccount.mock.calls[0];
    expect([await f.controllers.resolveDeparture("leaving"), await f.controllers.resolveDeparture("logout", "discard"), await f.controllers.resolveDeparture("logout", "save"), await access.discard()])
      .toEqual([unknownAccess, unknownAccess, unknownAccess, false]);
    f.access.readCreation.mockResolvedValue({ operationId, ...unsettled }); await f.controllers.check();
    expect([f.access.readCreation.mock.lastCall[0], access.state.provisioningUnknown, access.state.login]).toEqual([operationId, true, "jordan"]);
    expect([await f.controllers.resolveDeparture("logout", "discard"), access.state.login, access.retainedWork()]).toEqual([PROCEED, "", false]);
  });
  it("row 12: a form whose sign-in was replaced can't be checked any more, so Discard is offered", async () => {
    const f = identity(), { access } = f.controllers; await lostCreation(f); f.token.value = "renewed"; await nextTick();
    expect([await f.controllers.resolveDeparture("leaving"), f.confirmDeparture.mock.calls.length, access.retainedWork()]).toEqual([PROCEED, 1, false]);
  });
  it("row 13: Discard leaves even if Access cannot be read again", async () => {
    const f = identity(), { access } = f.controllers; await access.load(); access.setLevel("sam", "view"); f.access.read.mockRejectedValue(lost());
    expect([await f.controllers.resolveDeparture("leaving"), access.state.dirty]).toEqual([PROCEED, false]);
  });
  it("row 14: Discard cancels a credential change that was not sent", async () => {
    const decision = Promise.withResolvers(), write = vi.fn();
    const account = createAccountSettingsState({ token: () => "t", read: async () => ({ id: "a", login: "a", credentialRevision: 0, totpEnabled: false }), write, resolve: () => decision.promise });
    closes.push(account.dispose); await account.load();
    for (const [name, value] of [["currentPassword", "old"], ["newPassword", "new"], ["confirmPassword", "new"]]) account.setField(name, value);
    const changing = account.requestChange();
    expect([account.discard(), account.state.newPassword, account.state.locked]).toEqual([true, "", false]);
    decision.resolve("proceed");
    expect([await changing, account.state.confirmation, account.state.activity, write.mock.calls]).toEqual([false, null, { kind: "idle" }, []]);
  });
  it("row 14: a credential change already sent is busy", async () => {
    vi.useFakeTimers(); const f = identity(), { account } = f.controllers, wire = Promise.withResolvers(); f.account.write.mockReturnValueOnce(wire.promise); await account.load();
    for (const [name, value] of [["currentPassword", "old"], ["newPassword", "new"], ["confirmPassword", "new"]]) account.setField(name, value);
    await account.requestChange(); void account.confirmChange(); await vi.advanceTimersByTimeAsync(0);
    const leaving = f.controllers.resolveDeparture("leaving"); await vi.advanceTimersByTimeAsync(21);
    expect([await leaving, f.confirmDeparture.mock.calls]).toEqual([blocked("busy", accountPage), []]);
    wire.reject(refused()); await vi.advanceTimersByTimeAsync(0);
  });
  it("row 15: forms replaced while the dialog is open say that the context changed", async () => {
    const answer = Promise.withResolvers(), f = identity({ confirmDeparture: () => answer.promise }), { access } = f.controllers;
    await access.load(); access.setLevel("sam", "view"); const leaving = f.controllers.resolveDeparture("leaving"); await flushPromises();
    access.setLevel("sam", "edit"); f.config.value = { ...f.config.value, sessionGeneration: "next" }; await nextTick();
    expect(f.controllers.access).not.toBe(access); answer.resolve("save");
    expect(await leaving).toEqual(blocked("changed", accessPage));
  });
  it.each([["creating a vault", "A vault can't be created yet"], ["switching vaults", "The vault can't be switched yet"]])("row 16: a context that changes while %s is said", async (reason, title) => {
    const held = Promise.withResolvers(), allowed = ref(true);
    const f = await settings({ canCreateVault: () => allowed.value, createDrivers: () => ({ state: {}, resolveDeparture: () => held.promise, retains: () => false, dispose() {} }) });
    f.config.vaultId = "alpha";
    const leaving = reason === "creating a vault" ? f.session.requestCreateVault() : f.session.requestSelectVault({ id: "beta" });
    f.config.vaultId = "gamma"; allowed.value = false; held.resolve(PROCEED);
    expect([await leaving, f.shown(), f.visible.value, f.onCreateVault.mock.calls, f.onSelectVault.mock.calls]).toEqual([false,
      notice(title, "Your account, access or vault changed in the meantime.", null), true, [], []]);
  });
});

it("another vault that can't open now leaves Settings and its edits alone, and nothing is asked", async () => {
  const answer = vi.fn(async () => false), f = await settings({ vaultOpens: answer });
  f.config.vaultId = "alpha"; await f.session.selectPage(probe.id); f.session.pageState.edit(probe.id, "message", "typed");
  expect([await f.session.requestSelectVault({ id: "beta" }), f.visible.value, f.session.state.departureVisible, f.shown(), f.onSelectVault.mock.calls, answer.mock.calls])
    .toEqual([false, true, false, null, [], [[{ id: "beta" }]]]);
  answer.mockResolvedValue(true);
  expect(await decide(f, f.session.requestSelectVault({ id: "beta" }), "discard")).toBe(true);
  expect([f.visible.value, f.onSelectVault.mock.calls]).toEqual([false, [[{ id: "beta" }, "core:plugins"]]]);
});
it("a vault chosen before Settings was closed is not opened when its check ends", async () => {
  const held = Promise.withResolvers(), f = await settings({ vaultOpens: () => held.promise });
  f.config.vaultId = "alpha"; const choosing = f.session.requestSelectVault({ id: "beta" });
  f.visible.value = false; held.resolve(true);
  expect([await choosing, f.onSelectVault.mock.calls]).toEqual([false, []]);
});
it("nor if Settings was opened again meanwhile", async () => {
  const held = Promise.withResolvers(), f = await settings({ vaultOpens: () => held.promise });
  f.config.vaultId = "alpha"; const choosing = f.session.requestSelectVault({ id: "beta" });
  f.visible.value = false; await nextTick(); f.visible.value = true; held.resolve(true);
  expect([await choosing, f.visible.value, f.shown(), f.onSelectVault.mock.calls]).toEqual([false, true, null, []]);
});

it("a page starts loading in the turn that shows it, before it can render", async () => {
  const activate = vi.fn(), started = [];
  const f = await settings({ createDrivers: () => ({ state: {}, activate, open() {}, resolveDeparture: async () => PROCEED, dispose() {} }) });
  closes.push(watch(() => f.session.state.currentPageId, () => queueMicrotask(() => started.push(activate.mock.calls.length)), { flush: "sync" }));
  expect([await f.session.selectPage("core:sync"), started]).toEqual([true, [1]]);
});

describe("the notice belongs to every way of leaving", () => {
  async function lostSave() {
    const f = await settings(); await f.session.selectPage(probe.id); f.registry.commit.mockRejectedValue(lost()); f.registry.read.mockRejectedValue(lost());
    f.session.pageState.edit(probe.id, "message", "sent"); await f.session.pageState.commit(probe.id, "message"); return f;
  }
  const text = mayBeSaved("Probe");
  it.each([
    ["close", f => f.session.requestClose(), closeTitle],
    ["another page", f => f.session.selectPage("core:appearance"), "This page can't be left yet"],
    ["a page opened from outside", f => f.session.openSettings("core:appearance"), "This page can't be left yet"],
    ["Create vault", f => f.session.requestCreateVault(), "A vault can't be created yet"],
    ["the vault selector", f => f.session.requestSelectVault({ id: "beta" }), "The vault can't be switched yet"],
    ["reload", f => f.session.reloadCurrentPage(), "This page can't be reloaded yet"],
  ])("%s", async (_name, leave, title) => {
    const f = await lostSave(); await leave(f);
    expect([f.shown(), f.visible.value, f.session.state.currentPageId, f.onCreateVault.mock.calls, f.onSelectVault.mock.calls]).toEqual([notice(title, text, "check", "Close anyway"), true, probe.id, [], []]);
  });
  it("Check again closes once the server answers", async () => {
    const f = await lostSave(); await f.session.requestClose();
    expect([await f.session.actOnDepartureNotice(), f.shown()]).toEqual([false, notice(closeTitle, text, "check", "Close anyway")]);
    f.registry.read.mockResolvedValue({ values: { message: "sent" }, revision: 2 });
    expect([await f.session.actOnDepartureNotice(), f.visible.value, f.shown(), f.registry.commit.mock.calls.length]).toEqual([true, false, null, 1]);
  });
  it("Check again finishes the reload that was asked for", async () => {
    const f = await lostSave(); await f.session.reloadCurrentPage(); f.registry.read.mockResolvedValue({ values: { message: "sent" }, revision: 2 }); const reads = f.registry.read.mock.calls.length;
    expect([await f.session.actOnDepartureNotice(), f.registry.read.mock.calls.length - reads]).toEqual([true, 2]);
  });
  it("Check again finishes closing the permissions that were asked for", async () => {
    vi.useFakeTimers(); const f = await settings(); await permissionChoice(f); await f.session.toggleExpansion("probe"); expect(f.session.state.expandedPluginId).toBe("probe");
    const wire = Promise.withResolvers(); api.putPluginPermissions.mockReturnValueOnce(wire.promise); void f.session.permissions.setMaster("probe", true); await vi.advanceTimersByTimeAsync(0);
    const closing = f.session.toggleExpansion("probe"); await vi.advanceTimersByTimeAsync(10_001);
    expect([await closing, f.shown().title, f.session.state.expandedPluginId]).toEqual([false, "These permissions can't be closed yet", "probe"]);
    wire.resolve({ view: { ...permissionView, revision: 2, allowNetwork: true } }); await vi.advanceTimersByTimeAsync(0);
    expect([await f.session.actOnDepartureNotice(), f.session.state.expandedPluginId]).toEqual([true, null]);
  });
  it("a refused save on another page leads there and leaves the page on screen alone", async () => {
    const f = await settings(); await f.session.selectPage(probe.id); await f.session.selectPage("core:appearance");
    f.session.pageState.edit(probe.id, "message", "typed"); f.registry.commit.mockRejectedValue(refused());
    expect([await decide(f, f.session.requestClose(), "save"), f.shown()]).toEqual([false, notice(closeTitle, "Your change to Probe was not saved. Go to Probe to see why.", "page")]);
    await f.session.actOnDepartureNotice();
    expect([f.session.state.currentPageId, f.shown(), f.session.state.currentSnapshot.drafts]).toEqual([probe.id, null, { message: "typed" }]);
  });
  it("says nothing if Settings was already closed by something else", async () => {
    const f = await lostSave(), leaving = f.session.requestClose(); f.visible.value = false;
    expect([await leaving, f.shown()]).toEqual([false, null]);
  });
});

describe("Close anyway leaves an unconfirmed page as it is", () => {
  async function lostSave() {
    const f = await settings(); await f.session.selectPage(probe.id); f.registry.commit.mockRejectedValue(lost()); f.registry.read.mockRejectedValue(lost());
    f.session.pageState.edit(probe.id, "message", "sent"); await f.session.pageState.commit(probe.id, "message"); return f;
  }
  const page = f => { const { status, message, drafts, recovery } = f.session.pageState.snapshot(probe.id); return { status, message, drafts, label: recovery.label }; };
  const waiting = { status: "error", message: "Network Error", drafts: { message: "sent" }, label: "Check current status" };
  const beta = { id: "beta" };
  it.each([
    ["close", f => f.session.requestClose(), f => [f.visible.value], [false]],
    ["another page", f => f.session.selectPage("core:appearance"), f => [f.visible.value, f.session.state.currentPageId], [true, "core:appearance"]],
    ["Create vault", f => f.session.requestCreateVault(), f => [f.visible.value, f.onCreateVault.mock.calls], [false, [[]]]],
    ["the vault selector", f => f.session.requestSelectVault(beta), f => [f.visible.value, f.onSelectVault.mock.calls], [false, [[beta, "core:plugins"]]]],
  ])("%s, sending nothing", async (_name, leave, result, expected) => {
    const f = await lostSave(), sent = () => [f.registry.read.mock.calls.length, f.registry.commit.mock.calls.length]; await leave(f); const before = sent();
    expect([await f.session.leaveAnyway(), result(f), sent(), f.shown(), page(f)]).toEqual([true, expected, before, null, waiting]);
  });
  it("asks again only after the page was opened again, and a later check clears it", async () => {
    const f = await lostSave(); await f.session.selectPage("core:appearance"); await f.session.leaveAnyway();
    expect([await f.session.requestClose(), f.shown()]).toEqual([true, null]);
    await f.session.openSettings(probe.id);
    expect([f.visible.value, page(f), await f.session.requestClose(), f.shown()]).toEqual([true, waiting, false, notice(closeTitle, mayBeSaved("Probe"), "check", "Close anyway")]);
    f.session.stayOnPage(); f.registry.read.mockResolvedValue({ values: { message: "sent" }, revision: 2 });
    expect([await f.session.pageState.retry(probe.id), await f.session.requestClose(), f.registry.commit.mock.calls.length]).toEqual([true, true, 1]);
  });
  it("opening Settings again on the page it was closed on counts as opening the page", async () => {
    const f = await lostSave(); await f.session.requestClose(); await f.session.leaveAnyway(); await f.session.openSettings();
    expect([page(f), await f.session.requestClose(), f.shown().leaveLabel]).toEqual([waiting, false, "Close anyway"]);
  });
  it("waits for its own vault, and neither shows in nor holds up another one", async () => {
    let participant;
    const f = await settings({ registerParticipant: (_id, value) => { participant = value; return () => {}; } });
    f.config.accountId = "alice"; f.config.vaultId = "alpha"; await nextTick(); await f.session.selectPage(probe.id);
    f.registry.commit.mockRejectedValue(lost()); f.session.pageState.edit(probe.id, "message", "sent"); await f.session.pageState.commit(probe.id, "message");
    const settling = participant.settlePending("switching vaults"); await vi.waitFor(() => expect(f.shown()?.leaveLabel).toBe("Switch anyway"));
    f.session.stayOnPage(); expect(await settling).toBe(false);
    await f.session.requestSelectVault(beta); await f.session.leaveAnyway();
    expect([await participant.settlePending(), participant.hasUnsavedChanges()]).toEqual([true, false]);
    f.config.vaultId = "beta"; await nextTick(); await f.session.openSettings(probe.id);
    expect([page(f), await f.session.requestClose()]).toEqual([{ status: "idle", message: "", drafts: {}, label: "Retry" }, true]);
    f.config.vaultId = "alpha"; await nextTick(); await f.session.openSettings(probe.id);
    expect([page(f), await f.session.requestClose()]).toEqual([waiting, false]);
    f.registry.read.mockResolvedValue({ values: { message: "sent" }, revision: 2 });
    expect([await f.session.actOnDepartureNotice(), f.visible.value]).toEqual([true, false]);
  });
  it("is taken back by opening the page before its values are read again", async () => {
    const f = await lostSave(); await f.session.selectPage("core:appearance"); await f.session.leaveAnyway();
    f.registry.read.mockResolvedValue({ values: { message: "old" }, revision: 1 }); f.config.sessionGeneration = "next"; await nextTick();
    expect([await f.session.selectPage(probe.id), page(f), await f.session.requestClose()]).toEqual([true, waiting, false]);
  });
  it("can't be pressed while a check runs, which could still send the write again", async () => {
    const f = await lostSave(), read = Promise.withResolvers(); await f.session.requestClose(); f.registry.read.mockReturnValueOnce(read.promise);
    const checking = f.session.actOnDepartureNotice();
    expect([f.shown().checking, await f.session.leaveAnyway(), f.visible.value]).toEqual([true, false, true]);
    read.reject(lost()); expect([await checking, f.shown().checking, await f.session.leaveAnyway()]).toEqual([false, false, true]);
  });
  it("is not offered while the save still runs", async () => {
    vi.useFakeTimers(); const f = await settings(), wire = Promise.withResolvers(); await f.session.selectPage(probe.id); f.registry.commit.mockReturnValueOnce(wire.promise);
    f.session.pageState.edit(probe.id, "message", "sent"); void f.session.pageState.commit(probe.id, "message"); await vi.advanceTimersByTimeAsync(5001);
    const leaving = f.session.requestClose(); await vi.advanceTimersByTimeAsync(5001);
    expect([await leaving, f.shown().leaveLabel, await f.session.leaveAnyway()]).toEqual([false, "", false]);
    wire.reject(lost()); await vi.advanceTimersByTimeAsync(0);
  });
  it("Branding waits with its vault too", async () => {
    const f = await settings(); f.config.vaultId = "alpha"; await nextTick(); await f.session.selectPage("core:branding"); api.postBrand.mockRejectedValue(lost());
    f.session.core.editBrand("name", "New"); await f.session.core.saveBrand(); await f.session.requestClose();
    expect([await f.session.leaveAnyway(), f.visible.value, f.session.core.hasWork(), await f.session.core.settle()]).toEqual([true, false, false, true]);
    f.config.vaultId = "beta"; await nextTick(); expect(f.session.core.brandSnapshot().unknown).toBe(false); f.config.vaultId = "alpha"; await nextTick();
    await f.session.openSettings("core:branding");
    expect([f.session.core.brandSnapshot().canRetry, f.session.core.hasWork(), await f.session.requestClose()]).toEqual([true, true, false]);
    api.getConfig.mockResolvedValue({ brand: { name: "New" } });
    expect([await f.session.actOnDepartureNotice(), api.postBrand.mock.calls.length]).toEqual([true, 1]);
  });
  it.each([["busy"], ["failed"], ["changed"]])("is not offered for %s", async reason => {
    const leaveUnconfirmed = vi.fn(), departures = createSettingsDepartures({ currentPageId: () => "here", showPage: vi.fn() });
    await departures.leave({ reason: "closing Settings", steps: () => [{ resolve: async () => blocked(reason, syncPage), leaveUnconfirmed }] });
    expect([departures.notice.value.leaveLabel, await departures.leaveAnyway(), leaveUnconfirmed.mock.calls]).toEqual(["", false, []]);
  });
  it("is not offered for an unknown Access change, which says why", async () => {
    const f = await settings({ identityControllers: { resolveDeparture: async () => unknownAccess, access: { load: async () => {} } } }); await f.session.requestClose();
    expect([f.shown(), await f.session.leaveAnyway(), f.visible.value]).toEqual([notice(closeTitle,
      "It is not known whether your change to Access was saved. This decides who can use the vault, so it has to be checked first.", "check"), false, true]);
  });
});

describe("logout and session handoffs do not go around an unknown Access write", () => {
  const checkFirst = "It is not known whether your change to Access was saved. This decides who can use the vault, so it has to be checked first.";
  async function unknown(kind) {
    const f = identity(), registered = { registerParticipant: (id, callbacks) => { const release = registerSessionParticipant(id, callbacks); closes.push(release); return release; } };
    if (kind === "creation") await lostCreation(f);
    else { const { access } = f.controllers; f.access.write.mockRejectedValueOnce(lost()); f.access.readStatus.mockRejectedValue(lost()); await access.load(); access.setLevel("sam", "view"); await access.requestCommit(); }
    return { ...await settings({ identityControllers: f.controllers, ...registered }), io: f.access, access: f.controllers.access,
      answer() { const id = f.access.createAccount.mock.calls[0]?.[0].operationId; f.access.readCreation.mockResolvedValue({ operationId: id, committed: false, settled: false }); f.access.readStatus.mockResolvedValue({ matched: false }); } };
  }
  const waitForNotice = f => vi.waitFor(() => expect(f.shown()).not.toBeNull());
  it.each([
    ["creation", "logout", "You can't be logged out yet"], ["change", "logout", "You can't be logged out yet"],
    ["creation", "changing your credentials", "Your credentials can't be changed yet"], ["creation", "switching vaults", "The vault can't be switched yet"],
  ])("an unknown %s refuses %s and says so", async (kind, action, title) => {
    const f = await unknown(kind), leaving = resolveParticipants(action); await waitForNotice(f);
    expect([f.shown(), f.session.state.departureVisible]).toEqual([notice(title, checkFirst, "check"), false]);
    f.session.stayOnPage();
    expect([await leaving, f.shown(), f.access.retainedWork()]).toEqual(["cancel", null, true]);
  });
  it.each(["creation", "change"])("Check again goes on with the logout: an answered %s can then be discarded", async kind => {
    const f = await unknown(kind), leaving = resolveParticipants("logout"); await waitForNotice(f);
    expect([await f.session.actOnDepartureNotice(), f.shown().checking, f.access.retainedWork()]).toEqual([false, false, true]);
    f.answer(); await f.session.actOnDepartureNotice(); await vi.waitFor(() => expect(f.session.state.departureVisible).toBe(true));
    f.session.decideDeparture("discard");
    expect([await leaving, f.shown(), f.access.retainedWork()]).toEqual(["proceed", null, false]);
  });
  it("Check again goes on with the logout: a confirmed creation has nothing left to ask", async () => {
    const f = await unknown("creation"), leaving = resolveParticipants("logout"); await waitForNotice(f);
    f.io.readCreation.mockResolvedValue({ operationId: f.io.createAccount.mock.calls[0][0].operationId, committed: true, accountId: "jordan" });
    expect([await f.session.actOnDepartureNotice(), await leaving, f.session.state.departureVisible]).toEqual([true, "proceed", false]);
  });
  it("closing the app while the notice waits cancels the handoff", async () => {
    const f = await unknown("creation"), leaving = resolveParticipants("logout"); await waitForNotice(f); f.session.dispose();
    expect(await leaving).toBe("cancel");
  });
});

describe("Sync, plugin switches, plugin versions and permissions wait with their account and vault", () => {
  const homeInstance = { id: "home", label: "Home", plugin: "s", revision: 1, enabled: true, settings: { url: "old" }, secrets: [{ key: "token", label: "Token", set: false }], status: "idle", attention: null, lastSync: null, nextRetry: null,
    declaration: { settings: [{ key: "url", label: "URL", type: "text", default: "" }], secrets: [{ key: "token", label: "Token" }], capabilities: {} } };
  const kinds = {
    Sync: { page: "core:sync", label: "Sync", sent: () => api.syncDriver.mock.calls.length,
      async lose(f) { api.syncDriver.mockRejectedValue(lost()); await f.session.drivers.syncNow("home"); await flushPromises(); },
      unknown: f => f.session.drivers.state.unknown },
    Plugins: { page: "core:plugins", label: "Plugins", sent: () => api.putPluginPolicy.mock.calls.length,
      async lose(f) { api.putPluginPolicy.mockRejectedValue(lost()); await f.session.toggleAutoEnable(); },
      unknown: f => f.session.inventory.snapshot().unknown },
    "Plugin versions": { page: "core:plugins", label: "Plugins", sent: () => api.postPluginAccept.mock.calls.length,
      async prepare(f) { api.postPluginReview.mockResolvedValue(versionReview); await f.session.sources.openReview(offer); },
      async lose(f) { api.postPluginAccept.mockRejectedValue(lost()); await f.session.sources.confirm(); },
      unknown: f => f.session.sources.snapshot().step.name === "unknown" },
    Permissions: { page: "core:plugins", label: "Permissions for Probe", sent: () => api.putPluginPermissions.mock.calls.length,
      prepare: f => f.session.toggleExpansion("probe"),
      async lose(f) { api.putPluginPermissions.mockRejectedValue(lost()); await f.session.permissions.setMaster("probe", true); },
      unknown: f => f.session.permissions.snapshot("probe").unknown },
  };
  const names = Object.keys(kinds);
  // A switch or a permission that was not saved is still the user's choice.
  const asksAgain = name => ["Plugins", "Permissions"].includes(name);
  let online;
  async function lostChange(name) {
    let participant; const kind = kinds[name]; online = true;
    api.getDrivers.mockImplementation(async () => { if (!online) throw lost(); return { revision: 1, plugins: [{ id: "s", name: "S" }], notice: null, instances: [structuredClone(homeInstance)] }; });
    api.getPluginPermissions.mockImplementation(async () => { if (!online) throw lost(); return permissionView; }); api.getPluginPermissionRequests.mockResolvedValue([]);
    const catalog = ref(withSources({ plugins: [{ id: "probe", name: "Probe", enabled: true, runtime: { server: "s.js" } }], policy: { revision: 0, signature: "p", effectiveAutoEnable: true } }));
    const refreshCatalog = vi.fn(async () => { if (!online) throw lost(); return { status: "accepted", catalog: catalog.value }; });
    const f = await settings({ catalog, refreshCatalog, createDrivers: options => createDriverSettings({ ...options, subscribe: () => () => {}, acquireChanges: () => () => {}, unload: { set() {}, dispose() {} } }),
      registerParticipant: (_id, value) => { participant = value; return () => {}; } });
    f.config.accountId = "alice"; f.config.vaultId = "alpha"; await nextTick();
    await f.session.selectPage(kind.page); await kind.prepare?.(f); await flushPromises(); const lose = kind.lose(f); online = false; await lose; await flushPromises();
    const reads = () => api.getDrivers.mock.calls.length + refreshCatalog.mock.calls.length + api.getPluginPermissions.mock.calls.length;
    return { ...f, kind, participant, reads, unknown: () => kind.unknown(f), enter: async vault => { f.config.vaultId = vault; await nextTick(); await flushPromises(); } };
  }
  const why = f => notice(closeTitle, mayBeSaved(f.kind.label), "check", "Close anyway");
  it.each(names.flatMap(name => [
    [name, "close", f => f.session.requestClose(), f => [f.visible.value], [false]],
    [name, "another page", f => f.session.selectPage("core:appearance"), f => [f.visible.value, f.session.state.currentPageId], [true, "core:appearance"]],
    [name, "Create vault", f => f.session.requestCreateVault(), f => [f.visible.value, f.onCreateVault.mock.calls], [false, [[]]]],
    [name, "the vault selector", f => f.session.requestSelectVault({ id: "beta" }), f => [f.visible.value, f.onSelectVault.mock.calls.length], [false, 1]],
  ]))("%s: Close anyway leaves by %s and sends nothing", async (name, _way, leave, result, expected) => {
    const f = await lostChange(name); expect([await leave(f), f.shown().message, f.shown().leaveLabel]).toEqual([false, mayBeSaved(f.kind.label), "Close anyway"]);
    const before = [f.reads(), f.kind.sent()];
    expect([await f.session.leaveAnyway(), result(f), [f.reads(), f.kind.sent()], f.unknown(), f.shown()]).toEqual([true, expected, before, true, null]);
  });
  it.each(names)("%s: stays out of the other vault, and is checked again in its own", async name => {
    const f = await lostChange(name); await f.session.requestSelectVault({ id: "beta" });
    expect([await f.session.leaveAnyway(), await f.participant.settlePending("switching vaults"), f.participant.hasUnsavedChanges()]).toEqual([true, true, false]);
    online = true; await f.enter("beta"); await f.session.openSettings(f.kind.page); await flushPromises();
    expect([f.unknown(), await f.session.requestClose()]).toEqual([false, true]);
    online = false; await f.enter("alpha"); await f.session.openSettings(f.kind.page); await flushPromises();
    expect([f.unknown(), await f.session.requestClose(), f.shown()]).toEqual([true, false, why(f)]);
    online = true; const again = f.session.actOnDepartureNotice();
    if (asksAgain(name)) await decide(f, again, "discard");
    expect([await again, f.unknown(), f.visible.value, f.kind.sent()]).toEqual([true, false, false, 1]);
  });
  it.each(names)("%s: survives an access change and is checked again after it", async name => {
    const f = await lostChange(name); f.config.authorityRevision = "9:9"; await nextTick(); await flushPromises();
    expect([f.unknown(), await f.session.requestClose(), f.shown()]).toEqual([true, false, why(f)]);
    online = true; const again = f.session.actOnDepartureNotice();
    if (asksAgain(name)) await decide(f, again, "discard");
    expect([await again, f.unknown(), f.kind.sent()]).toEqual([true, false, 1]);
  });
  it.each(names)("%s: asks again after its page was opened again", async name => {
    const f = await lostChange(name); await f.session.selectPage("core:appearance"); await f.session.leaveAnyway();
    expect([await f.session.requestClose(), f.shown()]).toEqual([true, null]);
    await f.session.openSettings(f.kind.page); await flushPromises();
    expect([f.unknown(), f.session.state.expandedPluginId, await f.session.requestClose(), f.shown()]).toEqual([true, name === "Permissions" ? "probe" : null, false, why(f)]);
  });
  it.each(["Sync", "Plugins", "Permissions"])("%s: a discard confirmed after a vault switch touches neither vault", async name => {
    const f = await lostChange(name); online = true; await (name === "Sync" ? f.session.drivers : name === "Plugins" ? f.session.inventory : f.session.permissions).review("probe");
    if (name === "Sync") f.session.drivers.edit("home", "url", "alpha text");
    const discard = () => name === "Sync" ? f.session.discardDriverDraft("home") : name === "Plugins" ? f.session.discardInventoryChoice() : f.session.discardPermission("probe");
    const kept = () => name === "Sync" ? f.session.drivers.state.instances[0].fields[0].value : name === "Plugins" ? f.session.inventory.snapshot().intent?.type : !!f.session.permissions.snapshot("probe").draft;
    const alpha = kept(), confirming = discard(); await flushPromises(); expect(f.session.state.riskVisible).toBe(true);
    await f.enter("beta"); f.session.resolveRisk(true); expect(await confirming).toBe(false);
    await f.enter("alpha"); expect(kept()).toBe(alpha);
  });
  it("Sync: goes on reading when access is lost and restored with the page on screen", async () => {
    const f = await lostChange("Sync"); online = true; await f.session.drivers.review(); const reads = api.getDrivers.mock.calls.length;
    await f.enter(null); await f.enter("alpha");
    expect([api.getDrivers.mock.calls.length > reads, f.session.drivers.state.loaded, f.session.drivers.state.stale, f.session.drivers.state.canAdd]).toEqual([true, true, false, true]);
  });
  it("Sync: a typed key is asked about, and Discard keeps the unknown action", async () => {
    const f = await lostChange("Sync"); f.session.drivers.editKey("home", "token", "secret"); const input = () => f.session.drivers.state.instances[0].secrets[0].input;
    await f.session.requestClose();
    expect([await decide(f, f.session.leaveAnyway(), "cancel"), input(), f.visible.value]).toEqual([false, "secret", true]);
    expect([await decide(f, f.session.requestClose(), "discard"), input(), f.unknown(), f.visible.value]).toEqual([true, "", true, false]);
  });
  it("Permissions: edited request choices are asked about, and Discard keeps the unknown decision", async () => {
    const f = await lostChange("Permissions"); f.session.permissions.editRequest({ id: "r", pluginId: "probe", source: permissionView.source, scopes: [] }, { allowNetwork: true });
    await f.session.requestClose();
    expect([await decide(f, f.session.leaveAnyway(), "discard"), f.unknown(), f.session.permissions.departureIds()]).toEqual([true, true, []]);
  });
  it("Plugins: a saved switch whose result was not read can be left too", async () => {
    const f = await lostChange("Plugins"); online = true; await f.session.inventory.review(); f.session.inventory.discard(); online = false;
    api.putPluginPolicy.mockResolvedValue({ policy: { revision: 1, signature: "n" } }); await f.session.toggleAutoEnable(); await f.session.requestClose();
    expect([f.shown(), await f.session.leaveAnyway(), f.visible.value]).toEqual([
      notice(closeTitle, "Your change to Plugins was saved, but the result could not be read yet. That page will still offer to check.", "check", "Close anyway"), true, false]);
  });
});

describe("no handoff that asks Settings is refused silently", () => {
  const actions = [
    ["logout", "You can't be logged out yet", "Log out anyway", "log out"], ["changing your credentials", "Your credentials can't be changed yet", "Change anyway", "change them"],
    ["changing your access", "Your access can't be changed yet", "Change anyway", "change it"], ["switching vaults", "The vault can't be switched yet", "Switch anyway", "switch"],
    ["login", "You can't sign in yet", "Sign in anyway", "sign in"], ["finishing setup", "Setup can't be finished yet", "Continue anyway", "continue"],
  ];
  const kinds = {
    Sync: { label: "Sync", lose: f => { api.syncDriver.mockRejectedValueOnce(lost()); return f.session.drivers.syncNow("home"); }, unknown: f => f.session.drivers.state.unknown },
    Plugins: { label: "Plugins", lose: f => { api.putPluginPolicy.mockRejectedValueOnce(lost()); return f.session.toggleAutoEnable(); }, unknown: f => f.session.inventory.snapshot().unknown },
    "Plugin versions": { label: "Plugins", lose: async f => { api.postPluginAccept.mockRejectedValueOnce(lost()); api.postPluginReview.mockResolvedValue(versionReview); await f.session.sources.openReview(offer); return f.session.sources.confirm(); }, unknown: f => f.session.sources.snapshot().step.name === "unknown" },
    Permissions: { label: "Permissions for Probe", lose: f => { api.putPluginPermissions.mockRejectedValueOnce(lost()); return f.session.permissions.setMaster("probe", true); }, unknown: f => f.session.permissions.snapshot("probe").unknown },
    "a plugin page": { label: "Probe", lose: f => { f.registry.commit.mockRejectedValueOnce(lost()); f.session.pageState.edit(probe.id, "message", "sent"); return f.session.pageState.commit(probe.id, "message"); }, unknown: f => !!f.session.pageState.snapshot(probe.id).uncertain },
    Branding: { label: "Branding", lose: f => { api.postBrand.mockRejectedValueOnce(lost()); f.session.core.editBrand("name", "New"); return f.session.core.saveBrand(); }, unknown: f => f.session.core.brandSnapshot().unknown },
  };
  const names = Object.keys(kinds);
  const means = (label, verb) => `It is not known whether your change to ${label} was saved. If you ${verb} anyway, it may or may not have been saved, and that page will still offer to check${verb === "log out" ? " when you sign in again in this tab" : ""}.`;
  async function unknown(name) {
    let online = true; const answer = value => async () => { if (!online) throw lost(); return JSON.parse(JSON.stringify(value())); };
    const catalog = ref(withSources({ plugins: [{ id: "probe", name: "Probe", enabled: true, runtime: { server: "s.js" } }], policy: { revision: 0, signature: "p", effectiveAutoEnable: true } }));
    const instance = { id: "home", label: "Home", plugin: "s", revision: 1, enabled: true, settings: {}, secrets: [], declaration: { settings: [], secrets: [], capabilities: {} }, status: "idle", attention: null, lastSync: null, nextRetry: null };
    api.getDrivers.mockImplementation(answer(() => ({ revision: 1, plugins: [], notice: null, instances: [instance] }))); api.getPluginPermissions.mockImplementation(answer(() => permissionView));
    api.getPluginPermissionRequests.mockResolvedValue([]); api.getConfig.mockImplementation(answer(() => ({ brand: { name: "New" } })));
    const f = await settings({ catalog, refreshCatalog: answer(() => ({ status: "accepted", catalog: catalog.value })), createDrivers: options => createDriverSettings({ ...options, subscribe: () => () => {}, acquireChanges: () => () => {}, unload: { set() {}, dispose() {} } }),
      registerParticipant: (id, callbacks) => { const release = registerSessionParticipant(id, callbacks); closes.push(release); return release; } });
    f.registry.read.mockImplementation(answer(() => ({ values: { message: "sent" }, revision: f.registry.commit.mock.calls.length + 1 })));
    f.config.accountId = "alice"; f.config.vaultId = "alpha"; await nextTick();
    for (const page of ["core:sync", probe.id, "core:plugins"]) { await f.session.selectPage(page); await flushPromises(); }
    await f.session.permissions.load("probe"); const losing = kinds[name].lose(f); online = false; await losing; await flushPromises();
    await f.session.pageState.load(probe.id); f.visible.value = false;
    return { ...f, setOnline: value => { online = value; }, unknown: () => kinds[name].unknown(f), notice: () => vi.waitFor(() => { expect(f.shown()).not.toBeNull(); return f.shown(); }) };
  }
  it.each(actions)("%s says why, and Stay here refuses it", async (action, title, leaveLabel, verb) => {
    const f = await unknown("Sync"), leaving = resolveParticipants(action);
    expect(await f.notice()).toEqual(notice(title, means("Sync", verb), "check", leaveLabel));
    f.session.stayOnPage(); expect([await leaving, f.unknown(), f.shown()]).toEqual(["cancel", true, null]);
  });
  it.each(names)("%s: logout says why and goes on after Log out anyway", async name => {
    const f = await unknown(name), leaving = resolveParticipants("logout");
    expect(await f.notice()).toEqual(notice("You can't be logged out yet", means(kinds[name].label, "log out"), "check", "Log out anyway"));
    expect([await f.session.leaveAnyway(), await leaving, f.unknown(), f.shown()]).toEqual([true, "proceed", true, null]);
  });
  it.each(names)("%s: is still there after signing in again in the same tab", async name => {
    const f = await unknown(name), leaving = resolveParticipants("logout"); await f.notice(); await f.session.leaveAnyway(); expect(await leaving).toBe("proceed");
    const account = { ...f.config }; Object.assign(f.config, accountProjection({ guest: true }), { accountId: null, vaultId: "alpha" }); await nextTick(); await flushPromises();
    f.setOnline(true); Object.assign(f.config, account, { sessionGeneration: "again" }); await nextTick(); await flushPromises();
    await f.session.openSettings(name === "a plugin page" ? probe.id : name === "Branding" ? "core:branding" : name === "Sync" ? "core:sync" : "core:plugins"); await flushPromises();
    expect(f.unknown()).toBe(true);
  });
  it.each(names)("%s: Check again goes on with the logout once it is answered", async name => {
    const f = await unknown(name), leaving = resolveParticipants("logout"); await f.notice();
    expect([await f.session.actOnDepartureNotice(), f.shown().checking]).toEqual([false, false]);
    f.setOnline(true); await f.session.actOnDepartureNotice();
    if (["Plugins", "Permissions"].includes(name)) { await vi.waitFor(() => expect(f.session.state.departureVisible).toBe(true)); f.session.decideDeparture("discard"); }
    expect([await leaving, f.unknown(), f.shown()]).toEqual(["proceed", false, null]);
  });
  it.each(names)("%s: a write that outlasts the wait says so", async name => {
    vi.useFakeTimers(); const wire = Promise.withResolvers(), f = await settings({ createDrivers: options => createDriverSettings({ ...options, subscribe: () => () => {}, acquireChanges: () => () => {}, unload: { set() {}, dispose() {} } }),
      registerParticipant: (id, callbacks) => { const release = registerSessionParticipant(id, callbacks); closes.push(release); return release; } });
    api.getDrivers.mockResolvedValue({ revision: 1, plugins: [], notice: null, instances: [{ id: "home", label: "Home", plugin: "s", revision: 1, enabled: true, settings: {}, secrets: [], declaration: { settings: [], secrets: [], capabilities: {} }, status: "idle", attention: null }] });
    api.getPluginPermissions.mockResolvedValue(permissionView); api.getPluginPermissionRequests.mockResolvedValue([]);
    for (const page of ["core:sync", probe.id, "core:plugins"]) { await f.session.selectPage(page); await vi.advanceTimersByTimeAsync(0); } await f.session.permissions.load("probe");
    for (const call of [api.syncDriver, api.putPluginPolicy, api.putPluginPermissions, api.postBrand, api.postPluginAccept, f.registry.commit]) call.mockReturnValue(wire.promise);
    if (name === "a plugin page") { f.session.pageState.edit(probe.id, "message", "sent"); void f.session.pageState.commit(probe.id, "message"); }
    else if (name === "Branding") { f.session.core.editBrand("name", "New"); void f.session.core.saveBrand(); }
    else if (name === "Plugin versions") { api.postPluginReview.mockResolvedValue(versionReview); void f.session.sources.openReview(offer).then(() => f.session.sources.confirm()); }
    else void { Sync: () => f.session.drivers.syncNow("home"), Plugins: () => f.session.toggleAutoEnable(), Permissions: () => f.session.permissions.setMaster("probe", true) }[name]();
    await vi.advanceTimersByTimeAsync(0); const leaving = resolveParticipants("logout"); await vi.advanceTimersByTimeAsync(21_000);
    expect(f.shown()).toEqual(notice("You can't be logged out yet", `Your change to ${kinds[name].label} is still being saved or checked.`, "check"));
    f.session.stayOnPage(); expect(await leaving).toBe("cancel"); wire.reject(lost()); await vi.advanceTimersByTimeAsync(0);
  });
  it("a save chosen at logout that is refused says so and leads to its page", async () => {
    const f = await unknown("Sync"); f.setOnline(true); await f.session.drivers.review(); f.session.pageState.edit(probe.id, "message", "typed"); f.registry.commit.mockRejectedValue(refused());
    const leaving = resolveParticipants("logout"); await vi.waitFor(() => expect(f.session.state.departureVisible).toBe(true)); f.session.decideDeparture("save");
    expect(await f.notice()).toEqual(notice("You can't be logged out yet", "Your change to Probe was not saved. Go to Probe to see why.", "page"));
    await f.session.actOnDepartureNotice();
    expect([await leaving, f.visible.value, f.session.state.currentPageId, f.session.pageState.snapshot(probe.id).drafts]).toEqual(["cancel", true, probe.id, { message: "typed" }]);
  });
  it("a save chosen at logout whose reply is lost can be checked, and the logout goes on", async () => {
    const f = await unknown("Sync"); f.setOnline(true); await f.session.drivers.review(); f.session.pageState.edit(probe.id, "message", "sent"); f.registry.commit.mockRejectedValueOnce(lost());
    const leaving = resolveParticipants("logout"); await vi.waitFor(() => expect(f.session.state.departureVisible).toBe(true)); f.session.decideDeparture("save");
    expect(await f.notice()).toEqual(notice("You can't be logged out yet", means("Probe", "log out"), "check", "Log out anyway"));
    expect([await f.session.actOnDepartureNotice(), await leaving, f.registry.commit.mock.calls.length]).toEqual([true, "proceed", 1]);
  });
  it("a refused Sync change is asked about at logout instead of ending it", async () => {
    const f = await unknown("Sync"); f.setOnline(true); await f.session.drivers.review(); api.syncDriver.mockRejectedValueOnce(refused()); await f.session.drivers.syncNow("home"); await flushPromises();
    const leaving = resolveParticipants("logout"); await vi.waitFor(() => expect(f.session.state.departureVisible).toBe(true)); f.session.decideDeparture("discard");
    expect([await leaving, f.session.drivers.hasWork()]).toEqual(["proceed", false]);
  });
  it("Log out anyway does not carry the earlier Save to other pages, but asks about them", async () => {
    const f = await unknown("Sync"); f.setOnline(true); await f.session.drivers.review(); api.postBrand.mockResolvedValue({ name: "Typed" }); api.postBrand.mockClear();
    f.session.pageState.edit(probe.id, "message", "sent"); f.registry.commit.mockRejectedValueOnce(lost()); f.session.core.editBrand("name", "Typed");
    const leaving = resolveParticipants("logout"); await vi.waitFor(() => expect(f.session.state.departureVisible).toBe(true)); f.session.decideDeparture("save");
    expect((await f.notice()).message).toBe(means("Probe", "log out"));
    void f.session.leaveAnyway(); await vi.waitFor(() => expect(f.session.state.departureVisible).toBe(true));
    expect([f.session.state.departureMessage.includes("Branding"), api.postBrand.mock.calls.length, f.registry.commit.mock.calls.length]).toEqual([true, 0, 1]);
    f.session.decideDeparture("cancel");
    expect([await leaving, f.session.core.hasWork(), api.postBrand.mock.calls.length]).toEqual(["cancel", true, 0]);
  });
  it("an unknown change whose check a session refresh interrupts is still said", async () => {
    let participant; const f = await settings({ registerParticipant: (_id, value) => { participant = value; return () => {}; } });
    f.config.accountId = "alice"; f.config.vaultId = "alpha"; await nextTick(); await f.session.selectPage(probe.id); await flushPromises();
    f.registry.commit.mockRejectedValueOnce(lost()); f.registry.read.mockRejectedValue(lost()); f.session.pageState.edit(probe.id, "message", "sent"); await f.session.pageState.commit(probe.id, "message");
    expect(!!f.session.pageState.snapshot(probe.id).uncertain).toBe(true);
    const read = Promise.withResolvers(); f.registry.read.mockReturnValue(read.promise); void f.session.pageState.retry(probe.id); await flushPromises();
    const settling = participant.settlePending("logout"); await flushPromises();
    f.visible.value = false; f.config.sessionGeneration = "next"; await nextTick(); read.reject(lost());
    await vi.waitFor(() => expect(f.shown()?.message).toBe(means("Probe", "log out")));
    f.session.stayOnPage(); expect(await settling).toBe(false);
  });
  it.each(names)("%s: one Check again is enough after a session refresh whose reads failed", async name => {
    const f = await unknown(name), leaving = resolveParticipants("logout"); await f.notice();
    f.config.sessionGeneration = "next"; await nextTick(); await f.session.pageState.load(probe.id);
    expect([f.session.pageState.snapshot(probe.id).loaded, f.shown().message]).toEqual([false, means(kinds[name].label, "log out")]);
    f.setOnline(true); expect([await f.session.actOnDepartureNotice(), f.shown()]).toEqual([true, null]);
    if (["Plugins", "Permissions"].includes(name)) { await vi.waitFor(() => expect(f.session.state.departureVisible).toBe(true)); f.session.decideDeparture("discard"); }
    expect([await leaving, f.unknown(), f.registry.commit.mock.calls.length]).toEqual(["proceed", false, name === "a plugin page" ? 1 : 0]);
  });
  it("a write of an earlier session that still runs is said too", async () => {
    vi.useFakeTimers(); let participant; const f = await settings({ registerParticipant: (_id, value) => { participant = value; return () => {}; } }), wire = Promise.withResolvers();
    await f.session.selectPage(probe.id); f.registry.commit.mockReturnValueOnce(wire.promise); f.session.pageState.edit(probe.id, "message", "sent"); void f.session.pageState.commit(probe.id, "message");
    f.config.sessionGeneration = "next"; await vi.advanceTimersByTimeAsync(0); const settling = participant.settlePending("logout"); await vi.advanceTimersByTimeAsync(21_000);
    expect(f.shown()?.message).toBe("Your change to Probe is still being saved or checked."); f.session.stayOnPage(); expect(await settling).toBe(false);
    wire.reject(lost()); await vi.advanceTimersByTimeAsync(0);
  });
});
