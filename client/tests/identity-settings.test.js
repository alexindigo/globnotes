import { afterEach, expect, it, vi } from "vitest";
import { h, nextTick, ref } from "vue";
import { mount } from "@vue/test-utils";
import { heldOperation } from "../../tests/helpers/owned_operation.ts";
import { createIdentityAccountPage, createIdentitySettingsControllers } from "../identitySettings.js";
import { createIdentityAppSession } from "../appSession.js";
import { identitySessionKey } from "../appSessionPolicy.js";
import AccountSettings from "../components/settings/AccountSettings.vue";
import AccessSettings from "../components/settings/AccessSettings.vue";
import { registerSessionParticipant, resolveParticipants } from "../sessionActions.js";
import { createIdentityApplication } from "../identityApplication.js";
import { createIdentityTokenStorage } from "../tokenStorage.js";
import { accountProjection, identityFixtureIO } from "./helpers/account-projection.js";
import { createCoreSettingsAdapters } from "../coreSettingsAdapters.js";
import { PROCEED } from "../settingsDeparture.js";

const closes = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });
const configFor = (account = "alice", revision = 0, level = "admin") => ({
  accountId: account, principal: { kind: "account", id: account, login: account }, sessionGeneration: `session-${account}`,
  vaultId: "vault", authorityRevision: revision, capabilities: { canRead: true, canManageVault: level === "admin" },
});
const accountView = login => ({ id: login, login, credentialRevision: 0, totpEnabled: false });
const accessView = login => ({ revision: 0, signature: "signature", everybody: "view", grants: { [login]: "admin" }, named: [{ id: login, login }], declaredAdmin: null });
const controlled = (label, owner) => ({ label, owner: () => owner, progress: { kind: "controlled", clock: "external" } });
function fixture(options = {}) {
  const config = ref(configFor()), token = ref("alice-token");
  const account = { read: vi.fn(async () => accountView(config.value.accountId)), write: vi.fn(), enrol: vi.fn() };
  const access = { read: vi.fn(async () => accessView(config.value.accountId)), write: vi.fn(), createAccount: vi.fn() };
  const session = { key: () => identitySessionKey(config.value), snapshot: () => config.value,
    tokens: { getStoredToken: () => token.value, clearStoredToken: vi.fn(() => { token.value = null; }) },
    refresh: vi.fn(async () => true), invalidate: vi.fn(), logout: vi.fn(), beginCredentialHandoff: () => () => {}, ...options.session };
  const navigate = vi.fn(), toast = { add: vi.fn() };
  const controllers = createIdentitySettingsControllers({ session, account, access, navigate, toast,
    confirmDeparture: async () => "discard", ...options });
  closes.push(controllers.dispose);
  return { config, account, access, session, controllers, navigate, toast, token,
    replace(name = "bob", revision = 0) { config.value = configFor(name, revision); token.value = `${name}-token`; } };
}
it.each([[AccountSettings, "account"], [AccessSettings, "access"]])("clean replacement renders only the new owner in %s", async (View, kind) => {
  const f = fixture(); await f.controllers[kind].load();
  const wrapper = mount(View, { props: { controller: f.controllers[kind] } }); closes.push(() => wrapper.unmount());
  expect(wrapper.text()).toContain("alice"); f.replace(); await nextTick();
  await vi.waitFor(() => expect(f.controllers[kind].state.view).not.toBeNull());
  await wrapper.setProps({ controller: f.controllers[kind] });
  expect([wrapper.text().includes("alice"), wrapper.text().includes("bob")]).toEqual([false, true]);
});
it("an authority revision refreshes Access in place while retaining the mounted rows and Account", async () => {
  const f = fixture(), { account, access } = f.controllers;
  await Promise.all([account.load(), access.load()]);
  const previousView = access.state.view;
  const wrapper = mount({ render: () => h(AccessSettings, { controller: f.controllers.access }) });
  closes.push(() => wrapper.unmount());
  const row = wrapper.get('[data-account-row="alice"]').element;
  const next = Promise.withResolvers();
  f.access.read.mockReturnValueOnce(next.promise);
  try {
    f.config.value = configFor("alice", 1);
    await nextTick();
    expect(f.controllers.account).toBe(account);
    expect(f.controllers.access).toBe(access);
    expect(access.state.view).toBe(previousView);
    expect(access.state.loading).toBe(true);
    expect(wrapper.get('[data-account-row="alice"]').element).toBe(row);
    expect(f.account.read.mock.calls).toEqual([[{ token: "alice-token" }]]);
    expect(f.access.read.mock.calls).toEqual([[{ token: "alice-token" }], [{ token: "alice-token" }]]);
    next.resolve({ ...accessView("alice"), revision: 1, named: [{ id: "alice", login: "alice-renamed" }] });
    expect(await access.settle()).toBe(true);
    expect(access.state.view.revision).toBe(1);
    expect(wrapper.get('[data-account-row="alice"]').element).toBe(row);
    expect(row.textContent).toContain("alice-renamed");
  } finally { next.resolve(accessView("alice")); }
});
it.each([
  ["already loaded", "1:0", "2:0", 2, false],
  ["older view", "1:0", "2:0", 1, true],
  ["changed epoch", "2:0", "2:1", 2, true],
  ["non-standard previous revision", "1:0:extra", "2:0", 2, true],
  ["non-standard next revision", "1:0", "2:0:extra", 2, true],
  ["null previous revision", null, "2:0", 2, true],
  ["null next revision", "1:0", null, 2, true],
])("reloads Access only when needed after an authority refresh (%s)", async (_, previous, next, loadedRevision, reload) => {
  const f = fixture(), { access } = f.controllers;
  const updatedView = { ...accessView("alice"), revision: 2 };
  f.config.value = configFor("alice", previous);
  f.access.read.mockResolvedValue(updatedView).mockResolvedValueOnce({ ...updatedView, revision: loadedRevision });
  await access.load();
  expect(access.state.view.revision).toBe(loadedRevision);

  f.config.value = configFor("alice", next);
  expect(access.state.loading).toBe(reload);
  expect(await access.settle()).toBe(true);
  const read = [{ token: "alice-token" }];
  expect(f.access.read.mock.calls).toEqual(reload ? [read, read] : [read]);
  expect(access.state.view.revision).toBe(2);
});
it("retries Access on a revision-only update after an epoch reload fails", async () => {
  const f = fixture(), { access } = f.controllers;
  f.config.value = configFor("alice", "2:0");
  const oldView = { ...accessView("alice"), revision: 3 };
  const newView = { ...oldView, named: [{ id: "alice", login: "alice-renamed" }] };
  f.access.read.mockResolvedValueOnce(oldView)
    .mockRejectedValueOnce(Error("Access read failed")).mockResolvedValueOnce(newView);
  await access.load();
  const retainedView = access.state.view;

  f.config.value = configFor("alice", "2:1");
  expect(await access.settle()).toBe(true);
  expect(access.state.view).toBe(retainedView);
  expect(access.state.error).toBe("Access read failed");
  expect(access.state.loading).toBe(false);

  f.config.value = configFor("alice", "3:1");
  expect(await access.settle()).toBe(true);
  const read = [{ token: "alice-token" }];
  expect(f.access.read.mock.calls).toEqual([read, read, read]);
  expect(access.state.view.named).toEqual(newView.named);
  expect(access.state.error).toBe("");
});
it("retries Access when a failed read retained a view matching the next authority revision", async () => {
  const f = fixture(), { access } = f.controllers;
  f.config.value = configFor("alice", "1:0");
  const oldView = { ...accessView("alice"), revision: 3 };
  const newView = { ...oldView, named: [{ id: "alice", login: "alice-renamed" }] };
  f.access.read.mockResolvedValueOnce(oldView)
    .mockRejectedValueOnce(Error("Access read failed")).mockResolvedValueOnce(newView);
  await access.load();
  const retainedView = access.state.view;

  f.config.value = configFor("alice", "2:0");
  expect(await access.settle()).toBe(true);
  expect(access.state.view).toBe(retainedView);
  expect([access.loadedEpoch, access.state.view.revision, access.state.loading, access.state.error])
    .toEqual(["0", 3, false, "Access read failed"]);

  f.config.value = configFor("alice", "3:0");
  expect(await access.settle()).toBe(true);
  const read = [{ token: "alice-token" }];
  expect(f.access.read.mock.calls).toEqual([read, read, read]);
  expect(access.state.view.named).toEqual(newView.named);
  expect(access.state.error).toBe("");
});
it("reloads Access when a matching view still has a load in flight", async () => {
  const f = fixture(), { access } = f.controllers;
  f.config.value = configFor("alice", "1:0");
  f.access.read.mockResolvedValue({ ...accessView("alice"), revision: 2 });
  await access.load();

  const inFlight = access.load();
  expect([access.state.view.revision, access.state.loading]).toEqual([2, true]);
  f.config.value = configFor("alice", "2:0");
  await inFlight;
  expect(await access.settle()).toBe(true);
  expect(f.access.read).toHaveBeenCalledTimes(3);
  expect([access.state.view.revision, access.state.loading]).toEqual([2, false]);
});
it.each([
  ["accountId", "bob"], ["sessionGeneration", "new-session"], ["vaultId", "other"], ["token", "renewed-token"],
])("a change to %s replaces and retires both settings controllers", async (field, value) => {
  const f = fixture(), { account, access } = f.controllers;
  await Promise.all([account.load(), access.load()]);
  if (field === "token") f.token.value = value;
  else f.config.value = { ...f.config.value, [field]: value };
  expect(f.controllers.account).not.toBe(account);
  expect(f.controllers.access).not.toBe(access);
  expect(await Promise.all([account.load(), access.load()])).toEqual([null, null]);
  await f.controllers.settle();
  await Promise.all([f.controllers.account.settle(), f.controllers.access.settle()]);
  expect(f.controllers.account.state.view).not.toBeNull();
  expect(f.controllers.access.state.view).not.toBeNull();
});
it("an authority refresh during account creation does not lose the confirmed success notice", async () => {
  const response = Promise.withResolvers(), started = Promise.withResolvers();
  const f = fixture();
  f.access.createAccount.mockImplementation(request => { started.resolve(request); return response.promise; });
  const access = f.controllers.access;
  await access.load(); await access.openDialog("create");
  access.setField("login", "jordan"); access.setField("temporaryPassword", "temporary");
  const creation = access.submitDialog();
  const { operationId } = await started.promise;
  f.config.value = configFor("alice", 1);
  expect(f.controllers.access).toBe(access);
  response.resolve({ committed: true, operationId, accountId: "jordan" });
  expect(await creation).toBe(true);
  expect(f.toast.add.mock.calls).toEqual([[expect.objectContaining({ summary: "Account created and added", detail: "jordan can edit this vault after choosing a password." })]]);
});
it("clean full-identity replacement fences the original held Account read", async () => {
  const f = fixture(), old = f.controllers.account; let hold;
  f.account.read.mockImplementationOnce(async () => { await hold(); return accountView("obsolete"); });
  await heldOperation(controlled("old account read", old), boundary => { hold = boundary; return old.load(); }, async work => {
    await work.reached(); f.config.value = { ...f.config.value, sessionGeneration: "new-session" }; await nextTick();
    expect(f.controllers.account).not.toBe(old); await f.controllers.account.load();
    expect(await work.result()).toBeNull();
    expect([old.state.view, f.controllers.account.state.view.login]).toEqual([null, "alice"]);
  });
});
it("dirty Account retains its text until explicit local discard, with no replacement read", async () => {
  const f = fixture(), old = f.controllers.account; await old.load(); old.setField("newPassword", "retained");
  f.replace(); await nextTick(); expect(f.controllers.account).toBe(old); expect(await old.load()).toBeNull();
  expect(old.state.newPassword).toBe("retained");
  expect(await f.controllers.resolveDeparture("changing accounts", "discard")).toEqual(PROCEED);
  expect(f.account.read.mock.calls).toEqual([[{ token: "alice-token" }]]);
  expect(f.controllers.account).not.toBe(old); await f.controllers.account.load(); expect(f.controllers.account.state.view.login).toBe("bob");
});
it("excluded Access submitter remains retained while another participant settles", async () => {
  const f = fixture({ resolve: resolveParticipants }); await f.controllers.access.load();
  const access = f.controllers.access; let hold;
  closes.push(registerSessionParticipant("i14b-held-note", { hasUnsavedChanges: () => true, requestDecision: async () => "save", save: async () => { await hold(); return true; } }));
  access.setEverybody("none"); f.access.write.mockRejectedValueOnce({ response: { status: 409 } });
  await heldOperation(controlled("note settlement", access), boundary => { hold = boundary; return access.requestCommit(); }, async work => {
    await work.reached(); f.config.value = configFor("alice", 1); await nextTick();
    expect(f.controllers.work()).toEqual([]); expect(f.controllers.retainedWork()).toEqual(["access"]);
    expect(f.controllers.access).toBe(access); expect(f.access.write).not.toHaveBeenCalled();
    expect(await work.result()).toBe(false);
    expect(f.access.write.mock.calls.map(([payload, options]) => [payload.everybody, options])).toEqual([["none", { token: "alice-token" }]]);
    expect([access.state.needsReview, access.state.everybody]).toEqual([true, "none"]);
  });
});
it("self-demotion projection cannot dispose its original late Access acknowledgment", async () => {
  const f = fixture(); await f.controllers.access.load(); const access = f.controllers.access; let hold;
  access.setLevel("alice", "view"); await access.requestCommit();
  f.access.write.mockImplementationOnce(async payload => { await hold(); return { committed: true, updateId: payload.updateId, capabilities: { canManageVault: false } }; });
  await heldOperation(controlled("original ACL wire", access), boundary => { hold = boundary; return access.confirmChange(); }, async work => {
    await work.reached(); f.config.value = { ...configFor("alice", 2, "view"), vaultId: null }; await nextTick();
    expect(f.controllers.access).toBe(access); expect(await work.result()).toBe(true);
    expect([access.state.status, access.state.unknown, access.state.mutable]).toEqual(["Access saved.", false, false]);
    expect(f.access.write.mock.calls.map(([, options]) => options)).toEqual([{ token: "alice-token" }]);
  });
});
it("restored Admin authority reloads a self-demoted Access form without replacing its owner", async () => {
  const f = fixture(), { account, access } = f.controllers;
  await access.load();
  f.access.write.mockImplementation(async ({ updateId }) => ({
    committed: true, updateId, capabilities: { canManageVault: false },
  }));
  access.setLevel("alice", "view");
  expect(await access.requestCommit()).toBe(true);
  expect(await access.confirmChange()).toBe(true);
  expect(access.presentation.view).toBeUndefined();
  f.config.value = configFor("alice", 1, "view");
  expect(access.presentation.view).toBeUndefined();
  expect(f.access.read.mock.calls).toEqual([[{ token: "alice-token" }]]);

  const next = Promise.withResolvers();
  f.access.read.mockReturnValueOnce(next.promise);
  try {
    f.config.value = configFor("alice", 2);
    expect(access.presentation.view).toBeUndefined();
    next.resolve({ ...accessView("alice"), revision: 2 });
    expect(await access.settle()).toBe(true);
    expect(f.controllers.account).toBe(account);
    expect(f.controllers.access).toBe(access);
    expect(access.presentation.view?.revision).toBe(2);
    expect(f.access.read.mock.calls).toEqual([[{ token: "alice-token" }], [{ token: "alice-token" }]]);
  } finally { next.resolve(accessView("alice")); }
});
it.each(["demotion", "replacement"])("retained Access work does not render old Admin rows after %s", async change => {
  const f = fixture(); const original = f.controllers.access;
  await original.load(); original.setEverybody("none");
  const wrapper = mount(AccessSettings, { props: { controller: original } }); closes.push(() => wrapper.unmount());
  expect(wrapper.get('[data-account-row="alice"]').text()).toContain("alice");
  if (change === "demotion") f.config.value = configFor("alice", 1, "view");
  else f.replace();
  await nextTick();
  expect([f.controllers.access === original, original.state.dirty, wrapper.findAll('[data-account-row]').length,
    wrapper.find('[data-everybody-row]').exists()]).toEqual([true, true, 0, false]);
});
it.each([true, false])("the retained account creation can be checked after Admin ends (committed=%s)", async committed => {
  const f = fixture();
  f.access.createAccount.mockRejectedValueOnce(Error("reply lost"));
  const readCreation = vi.fn().mockRejectedValueOnce(Error("status unavailable"))
    .mockImplementation(async id => ({ operationId: id, committed, settled: true, ...(committed && { accountId: "jordan" }) }));
  const controllers = createIdentitySettingsControllers({ session: f.session, navigate: f.navigate, toast: f.toast, account: f.account,
    access: { ...f.access, readCreation } });
  closes.push(controllers.dispose);
  const original = controllers.access;
  await original.load(); await original.openDialog("create");
  original.setField("login", "jordan"); original.setField("temporaryPassword", "kept secret");
  expect(await original.submitDialog()).toBe(false);
  expect(original.state.provisioningUnknown).toBe(true);
  const { operationId } = f.access.createAccount.mock.calls[0][0];
  const wrapper = mount(AccessSettings, { props: { controller: original } }); closes.push(() => wrapper.unmount());
  f.config.value = { ...configFor("alice", 1, "view"), vaultId: null };
  await nextTick();
  expect([controllers.access === original, wrapper.findAll('[data-account-row]').length, wrapper.find('#access-temporary-password').exists()]).toEqual([true, 0, false]);
  const check = wrapper.findAll("button").find(button => button.text() === "Check account creation");
  expect(check).toBeDefined();
  await check.trigger("click"); await original.settle();
  expect([readCreation.mock.calls, f.access.createAccount.mock.calls.length, f.access.read.mock.calls.length]).toEqual([
    [[operationId, { token: "alice-token" }], [operationId, { token: "alice-token" }]], 1, 1,
  ]);
  expect(controllers.retainedWork()).toEqual([]);
});
it("instance Account keeps its own read through vault policy changes, but not account replacement", async () => {
  const f = fixture(); let hold;
  const page = createIdentityAccountPage({ session: f.session, account: f.account, navigate: f.navigate, toast: f.toast }); closes.push(page.dispose);
  f.account.read.mockImplementationOnce(async () => { await hold(); return accountView("alice"); });
  await heldOperation(controlled("instance account", page), boundary => { hold = boundary; return page.load(); }, async work => {
    await work.reached(); f.config.value = { ...configFor("alice", 1), vaultId: null };
    expect((await work.result()).login).toBe("alice"); f.replace(); expect(await page.load()).toBeNull();
  });
});
it("credential handoff defers expected authority failure until the admitted change signs out", async () => {
  const config = ref(configFor()); let token = "alice-token", hold;
  const session = createIdentityAppSession({ config: () => config.value, setConfig: value => { config.value = value; },
    tokens: { getStoredToken: () => token, clearStoredToken: () => { token = null; } },
    transport: { getConfig: vi.fn() }, stopRuntime() {}, applyBrand() {} }); closes.push(() => session.dispose()); session.adopt(config.value);
  const write = vi.fn(async payload => { await hold(); return { requiresLogin: true, updateId: payload.updateId }; }), navigate = vi.fn();
  const controllers = createIdentitySettingsControllers({ session, navigate, toast: { add() {} }, resolve: async () => "proceed",
    account: { read: async () => accountView("alice"), write } }); closes.push(controllers.dispose);
  const page = controllers.account; await page.load(); page.setField("currentPassword", "old"); page.setField("newPassword", "new"); page.setField("confirmPassword", "new"); await page.requestChange();
  await heldOperation(controlled("credential PATCH", page), boundary => { hold = boundary; return page.confirmChange(); }, async work => {
    await work.reached(); expect(await session.authorityChanged({ status: 401 })).toBe(false);
    config.value = { ...config.value, authorityRevision: 1 }; await nextTick(); expect(controllers.account).toBe(page);
    expect(await work.result()).toBe(true); expect(token).toBeNull(); expect(navigate.mock.calls).toEqual([[{ name: "login" }]]);
    expect(write.mock.calls.map(([, options]) => options)).toEqual([{ token: "alice-token" }]);
  });
});
it.each([401, 422])("a credential PATCH refusal %s only revalidates rejected session authority", async status => {
  const config = ref(configFor()), token = ref("alice-token"), denied = { response: { status: 401 } };
  const getConfig = vi.fn().mockRejectedValue(denied), navigate = vi.fn(), toast = { add: vi.fn() };
  const session = createIdentityAppSession({ config: () => config.value, setConfig: value => { config.value = value; },
    tokens: { getStoredToken: () => token.value, clearStoredToken: () => { token.value = null; } },
    transport: { getConfig }, stopRuntime() {}, applyBrand() {}, navigate });
  closes.push(session.dispose); session.adopt(config.value);
  const write = vi.fn().mockRejectedValue({ response: { status } });
  const controllers = createIdentitySettingsControllers({ session, navigate, toast, resolve: async () => "proceed",
    account: { read: async () => accountView("alice"), write } }); closes.push(controllers.dispose);
  const page = controllers.account; await page.load(); page.setField("currentPassword", "old"); page.setField("newPassword", "new"); page.setField("confirmPassword", "new");
  expect(await page.requestChange()).toBe(true);
  expect(await page.confirmChange()).toBe(false);
  await session.settle();
  expect([token.value, session.state.valid, getConfig.mock.calls.length, navigate.mock.calls, toast.add.mock.calls]).toEqual(status === 401
    ? [null, false, 1, [[{ name: "login" }]], []]
    : ["alice-token", true, 0, [], []]);
  expect(write).toHaveBeenCalledTimes(1);
});
it.each(["alice", "bob"])("clean forms wait for %s's projection during token retirement and never read a second account", async login => {
  const config = ref(configFor()), token = ref("alice-token");
  const session = createIdentityAppSession({ config: () => config.value, setConfig: value => { config.value = value; },
    tokens: { getStoredToken: () => token.value, storeToken: value => { token.value = value; } }, transport: {}, stopRuntime() {}, applyBrand() {} });
  closes.push(() => session.dispose()); session.adopt(config.value);
  const read = vi.fn(async () => accountView(config.value.accountId));
  const controllers = createIdentitySettingsControllers({ session, navigate: vi.fn(), toast: { add() {} }, account: { read } }); closes.push(controllers.dispose);
  await controllers.account.load(); const old = controllers.account;
  session.acceptToken(`${login}-renewed-token`, false);
  expect([session.key(), read.mock.calls, controllers.account === old]).toEqual([null, [[{ token: "alice-token" }]], true]);
  expect(session.adopt(configFor(login))).toBe(login === "alice");
  if (login === "alice") {
    await controllers.account.settle();
    expect(controllers.account).not.toBe(old);
    expect([controllers.account.state.view?.login, read.mock.calls]).toEqual(["alice", [[{ token: "alice-token" }], [{ token: "alice-renewed-token" }]]]);
  } else {
    expect(controllers.account).toBe(old);
    expect([session.state.reloadRequired?.actionLabel, await old.load(), read.mock.calls]).toEqual(["Reload", null, [[{ token: "alice-token" }]]]);
  }
});
it("group disposal fences every form before a sibling's original read finishes draining", async () => {
  const f = fixture({ resolve: async () => "proceed" }), page = f.controllers.account;
  await page.load(); page.setField("currentPassword", "old"); page.setField("newPassword", "new"); page.setField("confirmPassword", "new"); await page.requestChange();
  let holdWrite, holdRead;
  f.account.write.mockImplementationOnce(async payload => { await holdWrite(); return { requiresLogin: true, updateId: payload.updateId }; });
  f.access.read.mockImplementationOnce(async () => { await holdRead(); return accessView("alice"); });
  await heldOperation(controlled("disposing credential wire", page), boundary => { holdWrite = boundary; return page.confirmChange(); }, async writing => {
    await writing.reached();
    await heldOperation(controlled("disposing Access read", f.controllers), boundary => { holdRead = boundary; return f.controllers.access.load(); }, async reading => {
      await reading.reached(); const closing = f.controllers.dispose(); expect(f.controllers.dispose()).toBe(closing);
      const result = await writing.result();
      try { expect([result, f.navigate.mock.calls, f.session.tokens.clearStoredToken.mock.calls]).toEqual([false, [], []]); }
      finally { await reading.result(); expect((await closing).errors).toEqual([]); }
    });
  });
});
it.each(["account", "catalogue"])("the original %s read cannot publish after re-signing in with identical token bytes", async kind => {
  let hold;
  const old = accountProjection(), guest = accountProjection({ guest: true, level: "view" });
  const config = ref(old), tokens = createIdentityTokenStorage({ setCookie() {} });
  tokens.storeToken("same-token");
  const oldPlugin = { id: "original", name: "Original", enabled: true };
  const catalog = vi.fn(async () => ({ plugins: [] }));
  const app = createIdentityApplication({ config: () => config.value, setConfig: value => { config.value = value; }, tokens,
    toast: { add() {} }, store: { notePaths: [], noteMeta: [], recentlyOpened: [] },
    transport: identityFixtureIO({ getConfig: async () => guest, getPluginHostCatalog: catalog, getNoteIndex: async () => [] }),
    applyBrand() {}, account: { read: async () => { await hold(); return accountView("original"); } },
  });
  closes.push(app.dispose); app.session.adopt(old);
  const page = app.createAccountPage(), key = app.session.key();
  await heldOperation(controlled(`old ${kind} reply`, app.session), boundary => {
    hold = boundary;
    if (kind === "account") return page.load();
    catalog.mockImplementationOnce(async () => { await hold(); return { plugins: [oldPlugin] }; });
    return app.readerPlugins();
  }, async stale => {
    await stale.reached(); expect(await app.logoutFromSettings()).toBe(true);
    app.session.acceptToken("same-token", false); app.session.adopt(old);
    expect(app.session.key()).not.toBe(key);
    expect(await stale.result()).toEqual(kind === "account" ? null : []);
    expect(page.state.view).toBeNull();
    expect(app.session.snapshot()).toEqual(old);
  });
});
it.each(["review", "save"])("a late branding %s cannot apply to a replacement account", async intent => {
  const config = ref(configFor()), original = { name: "Original" }, stale = { name: "Alice draft" }, applyBrand = vi.fn();
  let hold;
  const session = createIdentityAppSession({ config: () => config.value, setConfig: value => { config.value = value; },
    tokens: { getStoredToken: () => "alice-token" }, transport: {}, stopRuntime() {}, applyBrand() {} });
  closes.push(session.dispose); session.adopt(config.value);
  const response = vi.fn(async () => { await hold(); return stale; });
  const brand = createCoreSettingsAdapters({ getBrand: () => original, writable: () => true, applyBrand,
    sessionKey: session.key, [intent === "review" ? "readBrand" : "writeBrand"]: response });
  closes.push(brand.dispose);
  brand.editBrand("name", stale.name);
  await heldOperation(controlled("old branding reply", brand), boundary => {
    hold = boundary; return intent === "review" ? brand.reviewBrand() : brand.saveBrand();
  }, async work => {
    await work.reached(); session.adopt(configFor("bob"));
    expect(await work.result()).toBe(false);
    expect([brand.brandSnapshot().name, brand.brandSnapshot().dirty, applyBrand.mock.calls]).toEqual([stale.name, true, []]);
  });
});
it.each([[null, { name: "home" }], ["/Welcome#heading", "/Welcome#heading"], ["//other.test", { name: "home" }]])("prepared setup opens its authorized destination %s and the reader catalog", async (redirect, target) => {
  const config = ref({ ...configFor(null), setupRequired: true, principal: { kind: "guest" }, sessionGeneration: "guest", capabilities: { canRead: false } });
  let token = null;
  const read = vi.fn(async path => path === "note-index" ? [] : ({ plugins: [{ id: "on", name: "On", enabled: true, version: "1", client: { editor: true }, manifest: "private" }, { id: "off", enabled: false }] }));
  const submit = vi.fn(async () => ({ access_token: "alice-token" })), navigate = vi.fn();
  const route = redirect ? { name: "setup", query: { redirect } } : null;
  const app = createIdentityApplication({ config: () => config.value, setConfig: value => { config.value = value; },
    tokens: { getStoredToken: () => token, storeToken: value => { token = value; } },
    transport: { read, getConfig: async () => configFor(), openPluginHostEvents: async () => () => {}, openVaultChanges: async () => () => {} },
    store: { notePaths: [], noteMeta: [], recentlyOpened: [] }, index: { subscribeAction: () => () => {}, subscribeChanges: () => () => {} },
    runtime: { createSdk: () => ({}), importModule: async () => ({}), removeOwner() {} },
    setup: { submit }, navigate, currentRoute: () => route,
    toast: { add() {} }, applyBrand() {}, resolve: async () => "proceed" }); closes.push(app.dispose);
  expect(read.mock.calls).toEqual([]); app.session.adopt(config.value);
  app.setup.setField("username", "alice"); app.setup.setField("password", "password"); app.setup.setField("everybody", "none");
  expect(await app.setup.finish()).toBe(true);
  expect([token, app.session.state.valid, navigate.mock.calls, app.setup.state.password]).toEqual(["alice-token", true, [[target]], ""]);
  expect(submit.mock.calls.map(([payload]) => [payload.username, payload.password, payload.everybody])).toEqual([["alice", "password", "none"]]);
  expect(await app.readerPlugins()).toEqual([{ id: "on", name: "On", version: "1", client: { editor: true } }]);
  expect(read.mock.calls).toEqual([["plugin-host"], ["note-index"], ["plugin-host"]]);
  expect([app.state.configReady, app.state.hasLiveConfig, app.state.noteShell]).toEqual([true, true, !redirect]);
  const accepted = config.value;
  expect(app.session.acceptToken("replacement-token", false)).toBe(true);
  expect([app.state.configReady, app.state.hasLiveConfig, app.state.noteShell, config.value]).toEqual([true, false, false, accepted]);
  expect(await app.readerPlugins()).toEqual([]);
  expect(read.mock.calls).toEqual([["plugin-host"], ["note-index"], ["plugin-host"]]);
  const closing = app.dispose(); expect(app.dispose()).toBe(closing); expect((await closing).errors).toEqual([]);
});
it.each([["/Welcome?source=local#heading", { redirect: "/Welcome?source=local#heading" }], ["//other.test", undefined]])("lost setup sends only a validated destination to sign-in (%s)", async (redirect, query) => {
  const config = ref({ ...configFor(null), setupRequired: true }), navigate = vi.fn();
  const submit = vi.fn(async () => { throw Error("reply lost"); });
  const status = vi.fn(async () => ({ setupRequired: false }));
  const route = { name: "setup", query: { redirect } };
  const app = createIdentityApplication({ config: () => config.value, setConfig: value => { config.value = value; },
    tokens: { getStoredToken: () => null }, transport: {}, store: { notePaths: [], noteMeta: [], recentlyOpened: [] },
    toast: { add() {} }, setup: { submit, readStatus: status }, navigate, currentRoute: () => route,
    resolve: async () => "proceed" });
  closes.push(app.dispose);
  app.setup.setField("username", "alice"); app.setup.setField("password", "fixture-password");
  expect(await app.setup.finish()).toBe(false);
  expect([submit.mock.calls.length, status.mock.calls.length, navigate.mock.calls]).toEqual([1, 1, [[{ name: "login", ...(query ? { query } : {}) }]]]);
});

it.each(["ack-config", "ack-post", "lost-reply"])("setup settlement cannot navigate from a retired route (%s)", async stage => {
  const config = ref({ ...configFor(null), setupRequired: true });
  let route = { name: "setup", fullPath: "/_/setup?redirect=/Original", query: { redirect: "/Original" } }, token = null;
  const navigate = vi.fn(), toast = { add: vi.fn() };
  let hold;
  const submit = vi.fn(async () => {
    if (stage !== "ack-config") await hold();
    if (stage === "lost-reply") throw Error("reply lost");
    return { access_token: "alice-token" };
  });
  const status = vi.fn(async () => ({ setupRequired: false }));
  const app = createIdentityApplication({ config: () => config.value, setConfig: value => { config.value = value; },
    tokens: { getStoredToken: () => token, storeToken: value => { token = value; } },
    transport: identityFixtureIO({ getConfig: async () => { if (stage === "ack-config") await hold(); return configFor(); } }),
    store: { notePaths: [], noteMeta: [], recentlyOpened: [] }, setup: { submit, readStatus: status },
    navigate, currentRoute: () => route, toast, applyBrand() {}, resolve: async () => "proceed" });
  closes.push(app.dispose);
  app.session.adopt(config.value);
  app.setup.setField("username", "alice"); app.setup.setField("password", "fixture-password");
  await heldOperation(controlled(`setup ${stage}`, app.setup), boundary => {
    hold = boundary; return app.setup.finish();
  }, async operation => {
    await operation.reached();
    route = { name: "login", fullPath: "/_/login?redirect=/Replacement", query: { redirect: "/Replacement" } };
    expect(await operation.result()).toBe(stage !== "lost-reply");
    expect([app.setup.state.password, navigate.mock.calls, toast.add.mock.calls]).toEqual(["", [], []]);
    expect(status).toHaveBeenCalledTimes(stage === "lost-reply" ? 1 : 0);
  });
});
