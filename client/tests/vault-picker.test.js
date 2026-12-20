// SPDX-License-Identifier: LGPL-3.0-only
import { mount } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import { createPinia } from "pinia";
import { createMemoryHistory, createRouter } from "vue-router";
import VaultPicker from "../components/VaultPicker.vue";
import { IDENTITY_APPLICATION } from "../identityApplication.js";
import Home from "../views/Home.vue";
import { isReadableVault, resolveLastVaultRedirect, settingsVaultScopePresentation, showVaultLanding, vaultPickerPresentation,
  vaultRoleLabel, visibleVaultEntries } from "../vaultPickerState.js";
import { clearLastVault, lastVaultStorageKey, readLastVault, writeLastVault } from "../vaultPreferenceScope.js";

vi.mock("primevue/usetoast", () => ({ useToast: () => ({ add: vi.fn() }) }));

const account = { kind: "account", login: "alex" };
const guest = { kind: "guest" };
const view = { canRead: true, canEdit: false, canManageVault: false };
const edit = { ...view, canEdit: true };
const admin = { ...edit, canManageVault: true };
const entries = [
  { id: "w", name: "work", status: "active", capabilities: admin },
  { id: "p", name: "projects", status: "active", capabilities: edit },
  { id: "r", name: "recipes", status: "active", capabilities: view },
  { id: "a", name: "archive", status: "unavailable", capabilities: admin },
  { id: "n", name: "private", status: "active", capabilities: { ...view, canRead: false } },
];
const registry = { layout: { mode: "named" }, vaults: entries, canCreateVault: true };
const emptyRegistry = { ...registry, vaults: [] };

it("scopes the last vault by instance and account, with an independent guest scope", () => {
  const memory = new Map();
  const storage = {
    getItem: key => memory.get(key),
    setItem: (key, value) => memory.set(key, value),
    removeItem: key => memory.delete(key),
  };
  expect(lastVaultStorageKey(undefined, null)).toBe('globnotes:last-vault:["","guest"]');
  expect(lastVaultStorageKey("/notes", "alex-id")).toBe('globnotes:last-vault:["/notes","alex-id"]');
  writeLastVault("/notes", "alex-id", "w", storage);
  writeLastVault("/notes", "alex-id", "", storage);
  writeLastVault("/notes", "alex-id", 3, storage);
  writeLastVault("/notes", null, "r", storage);
  writeLastVault("/other", "alex-id", "p", storage);
  expect([
    readLastVault("/notes", "alex-id", storage),
    readLastVault("/notes", null, storage),
    readLastVault("/other", "alex-id", storage),
    readLastVault("/notes", "other-id", storage),
  ]).toEqual(["w", "r", "p", null]);
  clearLastVault("/notes", "alex-id", storage);
  expect([readLastVault("/notes", "alex-id", storage), readLastVault("/notes", null, storage)]).toEqual([null, "r"]);
  expect(readLastVault("", null, { getItem: () => "" })).toBeNull();
});

it("keeps optional last-vault storage errors out of navigation", () => {
  const denied = () => { throw new DOMException("Storage blocked", "SecurityError"); };
  const storage = { getItem: denied, setItem: denied, removeItem: denied };
  expect(readLastVault("", null, storage)).toBeNull();
  expect(writeLastVault("", null, "w", storage)).toBeUndefined();
  expect(clearLastVault("", null, storage)).toBeUndefined();
});

it("redirects by stable ID only for an available and readable named vault", () => {
  const to = { query: {} };
  expect(resolveLastVaultRedirect(to, registry, "w", "/notes")).toEqual({ path: "/work/", replace: true });
  expect([null, "", "unknown", "a", "n"].map(id => resolveLastVaultRedirect(to, registry, id)))
    .toEqual([null, null, null, null, null]);
  expect(resolveLastVaultRedirect({ query: { choose: "1" } }, registry, "w")).toBeNull();
  expect(resolveLastVaultRedirect(to, { ...registry, layout: { mode: "root" } }, "w")).toBeNull();
});

it("labels grants and includes only the entries visible to the current principal", () => {
  expect([admin, edit, view, { canRead: false }, undefined].map(vaultRoleLabel)).toEqual(["Admin", "Edit", "View", "", ""]);
  expect(entries.map(isReadableVault)).toEqual([true, true, true, false, false]);
  expect(visibleVaultEntries(registry, true)).toEqual(entries.slice(0, 4));
  expect(visibleVaultEntries(registry, false)).toEqual(entries.slice(0, 3));
  expect(vaultPickerPresentation(registry, account)).toEqual({
    title: "Vaults", subtitle: "Signed in as alex.", showAccount: true, showCreateVault: true, showSignIn: false,
    items: [
      { id: "w", name: "work", available: true, role: "Admin", statusLabel: "", statusShortLabel: "", to: "/work/" },
      { id: "p", name: "projects", available: true, role: "Edit", statusLabel: "", statusShortLabel: "", to: "/projects/" },
      { id: "r", name: "recipes", available: true, role: "View", statusLabel: "", statusShortLabel: "", to: "/recipes/" },
      { id: "a", name: "archive", available: false, role: "", statusLabel: "Storage unavailable", statusShortLabel: "Unavailable", to: null },
    ],
  });
  expect(vaultPickerPresentation(registry, guest)).toEqual({
    title: "Vaults", subtitle: "", showAccount: false, showCreateVault: false, showSignIn: true,
    items: [
      { id: "w", name: "work", available: true, role: "", statusLabel: "", statusShortLabel: "", to: "/work/" },
      { id: "p", name: "projects", available: true, role: "", statusLabel: "", statusShortLabel: "", to: "/projects/" },
      { id: "r", name: "recipes", available: true, role: "", statusLabel: "", statusShortLabel: "", to: "/recipes/" },
    ],
  });
});

it("preserves the zero-vault copy whether or not creation is available", () => {
  expect(vaultPickerPresentation(emptyRegistry, account)).toEqual({
    title: "No vault access", subtitle: "You're signed in as alex. You can create a vault.",
    items: [], showAccount: true, showCreateVault: true, showSignIn: false,
  });
  expect(vaultPickerPresentation({ ...emptyRegistry, canCreateVault: false }, account).subtitle)
    .toBe("You're signed in as alex.");
});

it("projects the Settings vault selector from the active manageable vaults only", () => {
  const recipesAdmin = { ...entries[2], capabilities: admin };
  const twoAdmins = { ...registry, vaults: [entries[0], entries[1], recipesAdmin, ...entries.slice(3)] };
  expect(settingsVaultScopePresentation({ ...twoAdmins, layout: { mode: "root" } }, "w"))
    .toEqual({ vaultName: "", showSelector: false, menu: null });
  expect(settingsVaultScopePresentation(registry, "w"))
    .toEqual({ vaultName: "work", showSelector: false, menu: null });
  expect(settingsVaultScopePresentation(registry, "r"))
    .toEqual({ vaultName: "recipes", showSelector: false, menu: null });
  expect(settingsVaultScopePresentation(twoAdmins, "r")).toEqual({
    vaultName: "recipes", showSelector: true,
    menu: { title: "Manage vault settings", showAllVaults: false, canCreateVault: false, items: [
      { id: "w", name: "work", active: false, available: true, role: "Admin", statusLabel: "" },
      { id: "r", name: "recipes", active: true, available: true, role: "Admin", statusLabel: "" },
    ] },
  });
});

it("renders the landing for accepted picker routes and the signed-in root fallback", () => {
  const home = { name: "home" };
  const picker = { ...home, meta: { vaultRoute: { kind: "picker" } } };
  expect([
    showVaultLanding(picker, false, guest),
    showVaultLanding(home, false, account),
    showVaultLanding(home, true, account),
    showVaultLanding(home, false, guest),
    showVaultLanding({ name: "login" }, false, guest),
  ]).toEqual([true, true, false, false, false]);
});

it("renders the Home vault switcher with no desktop override of the hero anchor", async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/work/", name: "home", component: Home },
  ] });
  await router.push("/work/");
  const vaults = { snapshot: () => ({ layout: registry.layout, selected: entries[0] }), latestTarget: () => null };
  const wrapper = mount(Home, {
    global: { plugins: [createPinia(), router], provide: { [IDENTITY_APPLICATION]: { vaults } } },
  });
  try {
    const hero = wrapper.get("[data-home-vault-switcher]");
    expect(hero.classes()).toEqual(expect.arrayContaining(["absolute", "bottom-full"]));
    expect(hero.classes()).not.toContain("sm:relative");
  } finally {
    wrapper.unmount();
  }
});

it("renders picker rows and forwards the presentation's account and guest actions", async () => {
  const view = { render() {} };
  const router = createRouter({ history: createMemoryHistory("/notes"), routes: [
    { path: "/_/account", name: "account", component: view },
    { path: "/:path(.*)", component: view },
  ] });
  await router.push("/");
  const onCreateVault = vi.fn(), onSignIn = vi.fn();
  const wrapper = mount(VaultPicker, {
    props: { presentation: vaultPickerPresentation(registry, account), onCreateVault, onSignIn },
    global: { plugins: [createPinia(), router] },
  });
  try {
    expect(wrapper.get("h1").text()).toBe("Vaults");
    expect(wrapper.findAll("li a").map(link => link.attributes("href")))
      .toEqual(["/notes/work/", "/notes/projects/", "/notes/recipes/"]);
    expect(wrapper.get("li button:disabled").text()).toMatch(/archive.*Storage unavailable.*Unavailable/s);
    expect(wrapper.get('a[href="/notes/_/account"]').text()).toBe("Account");
    await wrapper.findAll("button").find(button => button.text() === "Create vault").trigger("click");
    expect(onCreateVault).toHaveBeenCalledOnce();
    await wrapper.setProps({ presentation: vaultPickerPresentation(registry, guest) });
    expect(wrapper.findAll("button").map(button => button.text())).toEqual(["Sign in"]);
    expect(wrapper.findAll("li").map(row => row.text())).toEqual(["work", "projects", "recipes"]);
    await wrapper.get("button").trigger("click");
    expect(onSignIn).toHaveBeenCalledOnce();
  } finally {
    wrapper.unmount();
  }
});
