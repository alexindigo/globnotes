// SPDX-License-Identifier: LGPL-3.0-only
import { mount } from "@vue/test-utils";
import { expect, it, vi } from "vitest";
import { createPinia } from "pinia";
import { createMemoryHistory, createRouter } from "vue-router";
import NavBar from "../partials/NavBar.vue";
import VaultSwitcherMenu from "../components/VaultSwitcherMenu.vue";
import Logo from "../components/Logo.vue";
import { IDENTITY_APPLICATION } from "../identityApplication.js";
import { vaultSwitcherPresentation } from "../vaultPickerState.js";
import { tabCheck, tabPlus } from "../icons.js";

const registry = {
  layout: { mode: "named" },
  vaults: [
    { id: "w", name: "work", status: "active", capabilities: { canRead: true, canManageVault: true } },
    { id: "r", name: "recipes", status: "active", capabilities: { canRead: true } },
    { id: "a", name: "archive", status: "unavailable", capabilities: { canRead: false } },
  ],
};
const accountMenu = vaultSwitcherPresentation(registry, "w", { signedIn: true, canCreateVault: true });

it("marks the current vault, labels roles and offers only the actions requested by the caller", () => {
  expect(accountMenu).toEqual({
    items: [
      { id: "w", name: "work", active: true, available: true, role: "Admin", statusLabel: "" },
      { id: "r", name: "recipes", active: false, available: true, role: "View", statusLabel: "" },
      { id: "a", name: "archive", active: false, available: false, role: "", statusLabel: "Unavailable" },
    ],
    showAllVaults: true,
    canCreateVault: true,
  });
  expect(vaultSwitcherPresentation(registry, "r", { showAllVaults: false })).toEqual({
    items: [
      { id: "w", name: "work", active: false, available: true, role: "", statusLabel: "" },
      { id: "r", name: "recipes", active: true, available: true, role: "", statusLabel: "" },
    ],
    showAllVaults: false,
    canCreateVault: false,
  });
});

it("renders and activates menu rows, skips disabled rows, and dismisses on Escape or outside press", async () => {
  const onSelect = vi.fn(), onAllVaults = vi.fn(), onCreateVault = vi.fn(), onClose = vi.fn();
  const wrapper = mount(VaultSwitcherMenu, {
    attachTo: document.body,
    props: { open: false, ...accountMenu, onSelect, onAllVaults, onCreateVault, onClose },
  });
  try {
    expect(wrapper.find('[role="menu"]').exists()).toBe(false);
    await wrapper.setProps({ open: true });
    const menu = wrapper.get('[role="menu"]');
    const [work, recipes, archive, allVaults, create] = menu.findAll('[role="menuitem"]');
    expect(menu.attributes("aria-label")).toBe("Switch vault");
    const labels = row => row.findAll(":scope > span").slice(0, 2).map(part => part.text());
    expect([labels(work), labels(recipes), labels(archive), allVaults.text(), create.text()])
      .toEqual([["work", "Admin"], ["recipes", "View"], ["archive", "Unavailable"], "All vaults", "Create vault"]);
    expect(work.attributes("aria-current")).toBe("true");
    expect(work.get("svg path").attributes("d")).toBe(tabCheck[0]);
    expect(create.findAll("svg path").map(path => path.attributes("d"))).toEqual(tabPlus);
    expect(archive.element.disabled).toBe(true);
    await archive.trigger("click");
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(work.element);
    await work.trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(recipes.element);
    await recipes.trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(allVaults.element);
    await allVaults.trigger("keydown", { key: "ArrowUp" });
    expect(document.activeElement).toBe(recipes.element);
    await recipes.trigger("click");
    await allVaults.trigger("click");
    await create.trigger("click");
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(accountMenu.items[1]);
    expect(onAllVaults).toHaveBeenCalledOnce();
    expect(onCreateVault).toHaveBeenCalledOnce();
    await work.trigger("pointerdown");
    expect(onClose).not.toHaveBeenCalled();
    await work.trigger("keydown", { key: "Escape" });
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(onClose.mock.calls).toEqual([[true], []]);
  } finally {
    wrapper.unmount();
  }
});

async function mountNav(mode, retired = false, routeMode = mode) {
  const view = { render() {} };
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/", name: "home", component: view },
    { path: "/_/search", name: "search", component: view },
    { path: "/:path(.*)", name: "note", component: view },
  ] });
  await router.push("/work/Seed");
  const target = { ...registry.vaults[0], layout: { mode } };
  router.currentRoute.value.meta.vaultRoute = { target: { ...target, layout: { mode: routeMode } } };
  const app = {
    vaults: { snapshot: () => retired ? {} : ({ layout: target.layout, selected: target }), latestTarget: () => target },
    state: { vaultSwitcher: accountMenu },
    switchVault: vi.fn(), openVaultPicker: vi.fn(), openVaultCreation: vi.fn(),
  };
  const wrapper = mount(NavBar, {
    attachTo: document.body,
    global: { plugins: [createPinia(), router], provide: { [IDENTITY_APPLICATION]: app } },
  });
  return { wrapper, app };
}

it("retains the admitted named header layout while live authority recovers", async () => {
  const { wrapper } = await mountNav("named", true);
  try {
    expect(wrapper.get("[data-vault-switcher] [data-vault-suffix]").text()).toBe("/work");
    expect(wrapper.get("nav").classes()).toContain("flex-wrap");
  } finally { wrapper.unmount(); }
});

it("lets a live root layout replace the retained named header", async () => {
  const { wrapper } = await mountNav("root", false, "named");
  try {
    expect(wrapper.find("[data-vault-switcher]").exists()).toBe(false);
    expect(wrapper.get("nav").classes()).not.toContain("flex-wrap");
  } finally { wrapper.unmount(); }
});

it("preserves the responsive linked logo in root layout", async () => {
  const { wrapper } = await mountNav("root");
  try {
    expect(wrapper.findAllComponents(Logo).map(logo => [logo.props("responsive"), logo.props("vaultName")]))
      .toEqual([[true, ""]]);
    expect(wrapper.get("a").attributes("href")).toBe("/");
    expect(wrapper.find("[data-vault-switcher]").exists()).toBe(false);
    expect(wrapper.find("[data-vault-switcher-phone]").exists()).toBe(false);
    await wrapper.setProps({ hideLogo: true });
    expect(wrapper.findComponent(Logo).exists()).toBe(false);
  } finally {
    wrapper.unmount();
  }
});

it("keeps both named triggers dimmed while opening the shared menu and forwarding actions", async () => {
  const { wrapper, app } = await mountNav("named");
  try {
    const desktop = wrapper.get("[data-vault-switcher]");
    const phone = wrapper.get("[data-vault-switcher-phone]");
    expect(desktop.get("[data-vault-suffix]").text()).toBe("/work");
    for (const trigger of [desktop, phone]) {
      const resting = trigger.classes();
      expect(resting).toContain("text-[#9CAFBF]/60");
      expect(resting).not.toContain("text-theme-text");
      expect(trigger.attributes("aria-expanded")).toBe("false");
      await trigger.trigger("click");
      expect(trigger.attributes("aria-expanded")).toBe("true");
      expect(trigger.classes()).toEqual([...resting, "bg-theme-background-elevated"]);
      expect(wrapper.get('[role="menu"]').element.parentElement).toBe(trigger.element.parentElement);
      await wrapper.get('[role="menu"]').trigger("keydown", { key: "Escape" });
      expect(trigger.attributes("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(trigger.element);
    }
    await desktop.trigger("click");
    await wrapper.findAll('[role="menuitem"]')[1].trigger("click");
    await desktop.trigger("click");
    await wrapper.findAll('[role="menuitem"]').find(row => row.text() === "All vaults").trigger("click");
    await desktop.trigger("click");
    await wrapper.findAll('[role="menuitem"]').find(row => row.text() === "Create vault").trigger("click");
    expect(app.switchVault).toHaveBeenCalledExactlyOnceWith(accountMenu.items[1]);
    expect(app.openVaultPicker).toHaveBeenCalledOnce();
    expect(app.openVaultCreation).toHaveBeenCalledOnce();
  } finally {
    wrapper.unmount();
  }
});
