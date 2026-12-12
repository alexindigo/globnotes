// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, createRouter } from "vue-router";

import Home from "../views/Home.vue";
import { useGlobalStore } from "../globalStore.js";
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
});
