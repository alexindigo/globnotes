// SPDX-License-Identifier: LGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { ref } from "vue";
import { createWebHistory } from "vue-router";
import { createIdentityApplication } from "../identityApplication.js";
import { createClientRouter, navigateCreatedVault } from "../router.js";
import { createIdentityTokenStorage } from "../tokenStorage.js";
import { accountProjection, identityFixtureIO, instanceProjection } from "./helpers/account-projection.js";
import { boundedMilestone } from "./helpers/bounded-milestone.js";
import { readLastVault, writeLastVault } from "../vaultPreferenceScope.js";

const prefix = "/instance";
const cleanups = [];
const capabilities = { canRead: true, canEdit: true, canManageVault: false };
const entry = (name, status = "active", canRead = true) => ({
  id: `${name}-id`, name, status, capabilities: { ...capabilities, canRead },
});

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  localStorage.clear();
  sessionStorage.clear();
});

async function fixture({ principal, canCreateVault = true, entries = [], mode = "named", landing = "/" } = {}) {
  let registry = { layout: { mode, revision: 1 }, vaults: entries, canCreateVault };
  let projection = { ...instanceProjection(principal ?? accountProjection()), layout: registry.layout };
  const config = ref(projection), setSettingsVisible = vi.fn();
  const tokens = createIdentityTokenStorage({ prefix, setCookie() {} });
  if (projection.principal.kind === "account") tokens.storeToken("alice-token");
  const getConfig = vi.fn(async () => projection);
  const io = identityFixtureIO({
    getConfig, getPluginHostCatalog: async () => ({ plugins: [] }), getNoteIndex: async () => [],
  });
  const postVault = vi.fn();
  const bindVault = io.bindVault;
  Object.assign(io, {
    getVaults: vi.fn(async () => registry), postVault,
    bindVault(target, current) {
      return { ...bindVault(target, current), getConfig: async () =>
        ({ ...projection, vaultId: target.id, capabilities: { ...projection.capabilities, ...target.capabilities, ...capabilities } }) };
    },
  });
  window.history.replaceState(null, "", `${prefix}/`);
  const history = createWebHistory(prefix);
  const view = { render() {} };
  const router = createClientRouter({ prefix, history, session: () => app.session, vaults: () => app.vaults,
    publishFact() {}, setTitle() {}, routeTable: [
      { path: "/", name: "home", component: view },
      { path: "/_/account", name: "account", component: view },
      { path: "/_/login", name: "login", component: view },
      { path: "/:path(.*)", name: "note", component: view },
    ],
  });
  const app = createIdentityApplication({
    config: () => config.value, setConfig: value => { config.value = value; },
    tokens, transport: io, vaults: { prefix }, store: { notePaths: [], noteMeta: [], recentlyOpened: [] },
    currentRoute: () => router.currentRoute.value, navigate: target => router.push(target),
    navigateVault: (path, options) => navigateCreatedVault(router, path, options),
    applyBrand() {}, toast: { add() {} }, setSettingsVisible,
  });
  cleanups.push(async () => { history.destroy(); (await app.dispose()).throwIfFailed(); });
  await router.push(landing);
  return {
    app, getVaults: io.getVaults, postVault, router, tokens, setSettingsVisible,
    receipt(payload, { availability = "active", layout = "named" } = {}) {
      const available = availability === "active";
      const member = entry(payload.name, availability);
      registry = { ...registry, layout: { mode: layout, revision: 2 }, vaults: [...registry.vaults, member] };
      projection = { ...projection, layout: registry.layout };
      return { operationId: payload.operationId, status: available ? "available" : "registered_unavailable",
        layoutRevision: 2, effects: { directory: true, acl: true, registered: true, available },
        vaultId: member.id, canonicalUrl: layout === "root" ? `${prefix}/` : `${prefix}/${member.name}/` };
    },
  };
}

it.each([
  ["family", "named", "/family/", 1],
  ["globnotes", "root", "/", 0],
])("opens %s and closes the creation controller through the real router", async (name, layout, path, addedEntries) => {
  const f = await fixture();
  expect(f.router.currentRoute.value.meta.vaultRoute?.kind).toBe("picker");
  const before = window.history.length;
  expect(f.app.openVaultCreation()).toBe(true);
  const controller = f.app.state.vaultCreation;
  controller.setName(name);
  f.postVault.mockImplementation(payload => f.receipt(payload, { layout }));
  expect(await controller.submit()).toBe(true);
  expect([f.router.currentRoute.value.fullPath, f.router.currentRoute.value.meta.vaultRoute?.kind,
    window.history.length - before, f.app.vaults.snapshot().selected?.id]).toEqual([path, "home", addedEntries, `${name}-id`]);
  expect([f.app.state.vaultCreationVisible, f.app.state.vaultCreation, f.app.state.noteShell,
    f.setSettingsVisible.mock.calls]).toEqual([false, null, true, [[false]]]);
  expect(readLastVault(prefix, "alice")).toBe(layout === "named" ? `${name}-id` : null);
  expect(f.postVault.mock.calls).toEqual([[{
    name, action: "create", operationId: expect.any(String), everybodyElse: "none",
  }, undefined]]);
});

it("replaces the old canonical entry before opening the new vault", async () => {
  const f = await fixture({ entries: [entry("globnotes")], mode: "root" });
  const initialPosition = window.history.state.position;
  const visits = [];
  f.router.afterEach((to, _from, failure) => {
    if (!failure) visits.push([to.fullPath, window.history.state.position, to.meta.vaultRoute.kind]);
  });
  expect(f.app.openVaultCreation()).toBe(true);
  const controller = f.app.state.vaultCreation;
  controller.setName("family");
  f.postVault.mockImplementation(payload => f.receipt(payload));
  expect(await controller.submit()).toBe(true);
  expect(visits).toEqual([["/globnotes/", initialPosition, "home"], ["/family/", initialPosition + 1, "home"]]);
  expect(window.history.state.back).toBe("/globnotes/");
});

it("opens the created vault when the receipt refresh overlaps the session's config refresh", async () => {
  const original = entry("globnotes");
  const f = await fixture({ entries: [original], mode: "root" });
  await f.router.push("/Seed#source:L1");
  const visits = [];
  f.router.afterEach((to, _from, failure) => {
    if (!failure) visits.push([to.fullPath, to.meta.vaultRoute.target.id]);
  });
  const receiptRead = Promise.withResolvers(), respondToReceiptRead = Promise.withResolvers();
  const oldRegistry = { layout: { mode: "root", revision: 1 }, vaults: [original], canCreateVault: true };
  f.getVaults.mockImplementationOnce(() => { receiptRead.resolve(); return respondToReceiptRead.promise; });

  expect(f.app.openVaultCreation()).toBe(true);
  const controller = f.app.state.vaultCreation;
  controller.setName("family");
  f.postVault.mockImplementation(payload => f.receipt(payload));
  const creating = controller.submit();
  try {
    await boundedMilestone(receiptRead.promise, "receipt follow-up is reading the registry");
    expect(await f.app.session.refresh()).toBe(true);
    expect(f.app.vaults.snapshot().layout).toEqual({ mode: "named", revision: 2 });
    respondToReceiptRead.resolve(oldRegistry);
    expect(await creating).toBe(true);
    expect(visits).toEqual([["/globnotes/Seed#source:L1", "globnotes-id"], ["/family/", "family-id"]]);
    expect([f.app.state.vaultCreation, f.app.state.vaultCreationVisible, f.app.vaults.snapshot().selected?.id])
      .toEqual([null, false, "family-id"]);
  } finally { respondToReceiptRead.resolve(oldRegistry); }
});

it.each([
  ["unavailable", "created_unavailable"],
  ["active", "created_navigation_failed"],
])("retains the receipt and dialog when the result is %s", async (availability, phase) => {
  const f = await fixture();
  f.app.openVaultCreation();
  const controller = f.app.state.vaultCreation;
  controller.setName("family");
  f.postVault.mockImplementation(payload => f.receipt(payload, { availability }));
  const unblock = f.router.beforeResolve(to => to.fullPath !== "/family/");
  expect(await controller.submit()).toBe(availability === "unavailable");
  expect(controller.snapshot()).toMatchObject({ phase, receipt: { vaultId: "family-id", canonicalUrl: `${prefix}/family/` } });
  expect([f.app.state.vaultCreationVisible, f.app.state.vaultCreation, f.router.currentRoute.value.fullPath]).toEqual([true, controller, "/"]);
  expect(f.setSettingsVisible).not.toHaveBeenCalled();
  unblock();
  if (availability === "active") {
    expect(await controller.openCreated()).toBe(true);
    expect([f.app.state.vaultCreation, f.router.currentRoute.value.fullPath]).toEqual([null, "/family/"]);
    expect(f.postVault).toHaveBeenCalledTimes(1);
  }
});

it("refuses close while creation is held and retires the controller with its credential", async () => {
  const f = await fixture();
  const reached = Promise.withResolvers(), receipt = Promise.withResolvers();
  f.app.openVaultCreation();
  const controller = f.app.state.vaultCreation;
  controller.setName("family");
  f.postVault.mockImplementation(payload => { reached.resolve(payload); return receipt.promise; });
  const creating = controller.submit();
  const payload = await reached.promise;
  try {
    expect(f.app.closeVaultCreation()).toBe(false);
    expect(f.app.openVaultCreation()).toBe(true);
    expect(f.app.state.vaultCreation).toBe(controller);
    f.tokens.storeToken("renewed-token");
    expect([f.app.state.vaultCreation, f.app.state.vaultCreationVisible, controller.snapshot().name]).toEqual([null, false, ""]);
  } finally { receipt.resolve(f.receipt(payload)); }
  expect(await creating).toBe(false);
  expect(f.router.currentRoute.value.fullPath).toBe("/");
});

it("retires a form when sign-in replaces its credential with the same token bytes", async () => {
  const { app } = await fixture();
  app.openVaultCreation();
  const original = app.state.vaultCreation;
  original.setName("retired");
  expect(app.session.acceptToken("alice-token", false)).toBe(true);
  expect(app.session.adopt(instanceProjection(accountProjection()))).toBe(true);
  expect([app.state.vaultCreation, original.snapshot().name]).toEqual([null, ""]);
  expect(await app.vaults.refresh()).toBe(true);
  expect(app.openVaultCreation()).toBe(true);
  expect([app.state.vaultCreation === original, app.state.vaultCreation.snapshot().name]).toEqual([false, ""]);
});

it.each([
  ["no vault access", accountProjection(), [], "home", true, []],
  ["readable and unavailable member vaults", accountProjection(), [entry("work"), entry("offline", "unavailable"), entry("private", "active", false)], "home", true, ["work", "offline"]],
  ["guest without public vaults", accountProjection({ guest: true }), [entry("offline", "unavailable"), entry("private", "active", false)], "login", false, []],
  ["guest with public vaults", accountProjection({ guest: true }), [entry("work"), entry("offline", "unavailable")], "home", false, ["work"]],
  ["restricted", { ...accountProjection(), principal: { ...accountProjection().principal, passwordChangeRequired: true } }, [], "account", false, []],
])("admits the right landing and account capability for %s", async (_label, principal, entries, route, canCreateVault, visible) => {
  const { app, router } = await fixture({ principal, entries, canCreateVault: principal.principal.kind === "account" });
  expect([router.currentRoute.value.name, app.state.noteShell, app.state.canCreateVault,
    app.state.visibleVaults.map(vault => vault.name)]).toEqual([route, false, canCreateVault, visible]);
  expect(app.openVaultCreation()).toBe(canCreateVault);
});

it("admits root for an unrestricted account without read access to sole globnotes", async () => {
  const { app, router } = await fixture({ mode: "root" });
  expect([router.currentRoute.value.name, router.currentRoute.value.meta.vaultRoute?.kind,
    app.state.noteShell, app.state.visibleVaults]).toEqual(["home", "picker", false, []]);
});

it.each([["account", false, "alice"], ["guest", true, null]])("reopens a %s vault, bypasses with All vaults, and remembers the next selection", async (_label, guest, accountId) => {
  writeLastVault(prefix, accountId, "work-id");
  const principal = accountProjection({ guest });
  const { app, router } = await fixture({ principal, entries: [entry("work"), entry("recipes")] });
  expect([router.currentRoute.value.fullPath, router.currentRoute.value.href, window.history.state.back])
    .toEqual(["/work/", `${prefix}/work/`, null]);
  expect(await app.openVaultPicker()).toBeUndefined();
  expect([router.currentRoute.value.fullPath, app.state.showVaultLanding, readLastVault(prefix, accountId)])
    .toEqual(["/?choose=1", true, "work-id"]);
  expect(await app.switchVault(app.state.visibleVaults[1])).toBeUndefined();
  expect([router.currentRoute.value.fullPath, app.state.showVaultLanding, readLastVault(prefix, accountId)])
    .toEqual(["/recipes/", false, "recipes-id"]);
  expect(readLastVault(prefix, guest ? "alice" : null)).toBeNull();
});

it.each([
  ["/", "offline-id", "/"],
  ["/", "private-id", "/"],
  ["/?choose=1", "work-id", "/?choose=1"],
])("keeps a guest at the picker for %s with %s remembered", async (landing, saved, expected) => {
  writeLastVault(prefix, null, saved);
  const { app, router } = await fixture({
    principal: accountProjection({ guest: true }), landing,
    entries: [entry("work"), entry("offline", "unavailable"), entry("private", "active", false)],
  });
  expect([router.currentRoute.value.fullPath, app.state.showVaultLanding,
    app.state.vaultPicker.items.map(vault => vault.name), app.state.vaultPicker.showSignIn])
    .toEqual([expected, true, ["work"], true]);
});
