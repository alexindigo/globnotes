// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, createRouter } from "vue-router";

import Home from "../views/Home.vue";
import { useGlobalStore } from "../globalStore.js";
import { IDENTITY_APPLICATION } from "../identityApplication.js";
import { bindVaultPaths } from "../notePath.js";
import { createVaultState } from "../vaultState.js";
import { accountProjection } from "./helpers/account-projection.js";

vi.mock("../api.js", async original => ({
  ...await original(),
  getNotes: vi.fn().mockResolvedValue([]),
  getTags: vi.fn().mockResolvedValue([]),
  apiErrorHandler: vi.fn(),
}));
vi.mock("primevue/usetoast", () => ({ useToast: () => ({ add: vi.fn() }) }));

const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: "/", name: "home", component: { template: "<div/>" } },
    { path: "/_/new", name: "new", component: { template: "<div/>" } },
    { path: "/_/search", name: "search", component: { template: "<div/>" } },
    { path: "/:path(.*)", name: "note", component: { template: "<div/>" } },
  ],
});

describe("Home empty vault", () => {
  it("shows the greeting WITH a rendered create CTA", async () => {
    setActivePinia(createPinia());
    const store = useGlobalStore();
    store.config = {
      ...accountProjection({ level: "edit" }),
      notesPath: "/vault",
      quickAccessLimit: 4,
      quickAccessSort: "lastModified",
      quickAccessTerm: "*",
    };
    const wrapper = mount(Home, { global: { plugins: [router] } });
    await flushPromises();

    expect(wrapper.text()).toContain("No notes yet");
    expect(wrapper.text()).not.toContain("/vault");
    // The CTA must be a real rendered button — an unresolved component
    // renders nothing (regression guard for missing imports).
    const btn = wrapper.find("button");
    expect(btn.exists()).toBe(true);
    expect(btn.text()).toContain("Create new note");
  });

  it("hides the CTA in read-only vaults", async () => {
    setActivePinia(createPinia());
    const store = useGlobalStore();
    store.config = {
      ...accountProjection({ guest: true, level: "view" }),
      notesPath: "/vault",
      quickAccessLimit: 4,
      quickAccessSort: "lastModified",
      quickAccessTerm: "*",
    };
    const wrapper = mount(Home, { global: { plugins: [router] } });
    await flushPromises();

    expect(wrapper.text()).toContain("No notes yet");
    expect(wrapper.text()).not.toContain("Create new note");
  });

  it("waits for config before the quick-access fetch (no NaN limit)", async () => {
    const { getNotes } = await import("../api.js");
    getNotes.mockClear();
    setActivePinia(createPinia());
    const store = useGlobalStore();
    store.config = {}; // config fetch hasn't landed yet
    mount(Home, { global: { plugins: [router] } });
    await flushPromises();
    expect(getNotes).not.toHaveBeenCalled();

    store.config = {
      ...accountProjection({ level: "edit" }),
      notesPath: "/vault",
      quickAccessLimit: 4,
      quickAccessSort: "lastModified",
      quickAccessTerm: "*",
    };
    await flushPromises();
    expect(getNotes).toHaveBeenCalledWith("*", "lastModified", "desc", 5);
  });

  it("updates note and Show more links when the registry changes layout before the route commits", async () => {
    const { getNotes } = await import("../api.js");
    getNotes.mockClear().mockResolvedValueOnce([{ path: "family/Same" }, { path: "Another" }]);
    const capabilities = { canRead: true, canEdit: true, canManageVault: true };
    const member = name => ({ id: name, name, status: "active", capabilities });
    const globnotes = member("globnotes");
    const vaults = createVaultState({ prefix: "", captureCredential: () => () => true, io: {
      getVaults: vi.fn()
        .mockResolvedValueOnce({ layout: { mode: "root", revision: 1 }, vaults: [globnotes], canCreateVault: true })
        .mockResolvedValueOnce({ layout: { mode: "named", revision: 2 }, vaults: [globnotes, member("family")], canCreateVault: true }),
      bindVault: target => ({ getConfig: () => ({ vaultId: target.id, capabilities }) }),
    } });
    const unbind = bindVaultPaths(() => vaults.transportScope()?.target);
    let wrapper;
    try {
      expect((await vaults.prepare("/")).commit()).toBe(true);
      setActivePinia(createPinia());
      useGlobalStore().config = {
        ...accountProjection({ level: "edit" }),
        quickAccessLimit: 1,
        quickAccessSort: "lastModified",
        quickAccessTerm: "inbox",
      };
      await router.push("/");
      wrapper = mount(Home, { global: { plugins: [router], provide: { [IDENTITY_APPLICATION]: { vaults } } } });
      await flushPromises();
      const links = () => wrapper.findAll("a").map(link => [link.attributes("title"), link.attributes("href")]);
      expect(links()).toEqual([[undefined, "/family/Same"], ["Show more", "/_/search?term=inbox&sortBy=2"]]);

      expect(await vaults.refresh()).toBe(true);
      await wrapper.vm.$nextTick();
      expect([router.currentRoute.value.fullPath, vaults.retainedTarget().layout.mode]).toEqual(["/", "root"]);
      expect(wrapper.get("[data-vault-suffix]").text()).toBe("/globnotes");
      expect(links()).toEqual([
        [undefined, "/globnotes/family/Same"],
        ["Show more", "/_/search?term=inbox&sortBy=2&vault=globnotes"],
      ]);
      expect(getNotes).toHaveBeenCalledExactlyOnceWith("inbox", "lastModified", "desc", 2);
    } finally {
      wrapper?.unmount();
      unbind();
      await vaults.dispose();
    }
  });
});
