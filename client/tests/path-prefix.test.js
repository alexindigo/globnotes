import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { appRelativeUrl, readPathPrefix } from "../pathPrefix.js";
import { createIdentityTokenStorage } from "../tokenStorage.js";
import { identityTokenScope } from "../../shared/identity_token.ts";

vi.mock("../api.js", async original => ({ ...await original(), getPluginHostCatalog: vi.fn(), openPluginHostEvents: vi.fn(), invokePluginCommand: vi.fn(), getPluginSettings: vi.fn() }));

let wrapper, adapter, runtime;
afterEach(() => {
  wrapper?.unmount(); wrapper = null;
  adapter?.dispose(); adapter = null;
  runtime?.stop(); runtime = null;
  document.querySelectorAll('meta[name="globnotes-prefix"]').forEach(node => node.remove());
  sessionStorage.clear(); localStorage.clear(); vi.unstubAllGlobals();
});
function prefix(value) {
  const meta = document.createElement("meta");
  meta.name = "globnotes-prefix"; meta.content = value; document.head.appendChild(meta);
  return meta;
}

describe("shared path-prefix reader", () => {
  it.each([
    ["/notes/a%2Fb%252F%3F%23?x=%2F&x=2#source:L2", "/notes", "/a%2Fb%252F%3F%23?x=%2F&x=2#source:L2"],
    ["/notes/work/Doc#h1", "/notes", "/work/Doc#h1"],
    ["/notes/notes/A#edit", "/notes", "/notes/A#edit"],
    ["/notes/A#edit", "/notes/", "/A#edit"],
    ["/notes?x=1#view:L2", "/notes", "/?x=1#view:L2"],
    ["/notes/A#edit", "", "/notes/A#edit"],
    ["/notes-other/A#source", "/notes", null],
    ["/notes%2FA#source", "/notes", null],
    ["/A#source", "/notes", null],
    ["http://other.home/notes/A#source", "/notes", null],
    ["https://globnotes.home/notes/A#source", "/notes", null],
    ["http://globnotes.home:8081/notes/A#source", "/notes", null],
  ])("translates %s through prefix %s exactly once", (href, base, expected) => {
    expect(appRelativeUrl(href, "http://globnotes.home/notes/A", base)).toBe(expected);
  });
  it("defaults absent/empty metadata to the root prefix", () => {
    expect(readPathPrefix()).toBe(""); prefix(""); expect(readPathPrefix()).toBe("");
  });
  it("reads at each caller boundary and preserves the published prefix literally", () => {
    const meta = prefix("/notes"); expect(readPathPrefix()).toBe("/notes");
    meta.content = "/nested notes/"; expect(readPathPrefix()).toBe("/nested notes/");
  });
  it("uses the cookie root fallback and binds each token owner to its instance prefix", () => {
    const cookie = vi.spyOn(document, "cookie", "set");
    try {
      const root = createIdentityTokenStorage();
      root.storeToken("root", true);
      expect(cookie).toHaveBeenLastCalledWith("globnotes_session_root=root; Path=/; SameSite=Strict");
      const meta = prefix("/notes"), nested = createIdentityTokenStorage();
      meta.content = "/changed";
      nested.storeToken("nested", true);
      expect(cookie).toHaveBeenLastCalledWith("globnotes_session_2f6e6f746573=nested; Path=/notes; SameSite=Strict");
      expect(localStorage.getItem(identityTokenScope("/notes").key)).toBe("nested");
      expect(localStorage.getItem(identityTokenScope("/changed").key)).toBeNull();
      nested.clearStoredToken();
      expect(cookie).toHaveBeenLastCalledWith("globnotes_session_2f6e6f746573=; Path=/notes; SameSite=Strict; Max-Age=0");
      expect([root.getStoredToken(), nested.getStoredToken()]).toEqual(["root", null]);
    } finally { cookie.mockRestore(); }
  });
  it("Logo and branding adapters produce the same prefixed custom-asset consumer URLs", async () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
    prefix("/notes"); setActivePinia(createPinia());
    const { useGlobalStore } = await import("../globalStore.js");
    const brand = { name: "Vault", files: ["logo.svg", "icon.png"] };
    useGlobalStore().config = { brand };
    const { default: Logo } = await import("../components/Logo.vue");
    const { createCoreSettingsAdapters } = await import("../coreSettingsAdapters.js");
    wrapper = mount(Logo, { props: { responsive: true } });
    adapter = createCoreSettingsAdapters({ getBrand: () => brand, applyBrand() {}, writable: () => true });
    expect(wrapper.findAll("img").map(node => node.attributes("src"))).toEqual([
      expect.stringMatching(/^\/notes\/_\/brand\/logo.svg\?v=/), expect.stringMatching(/^\/notes\/_\/brand\/icon.png\?v=/),
    ]);
    expect(adapter.brandSnapshot().files.logo.preview).toBe("/notes/_/brand/logo.svg?v=0");
  });
  it("runtime default prefix retains module-load capture for actual module imports", async () => {
    vi.resetModules(); const meta = prefix("/notes");
    const { createPluginRuntime } = await import("../pluginRuntime.js");
    meta.content = "/changed-after-import";
    const importModule = vi.fn(async () => ({ activate() {} }));
    runtime = createPluginRuntime({
      readCatalog: async () => ({ plugins: [{ id: "a plugin", enabled: true, runtime: { client: true } }] }),
      openEvents: async () => () => {}, getSession: () => "fixture", importModule, createSdk: () => ({}), removeOwner() {},
    });
    await runtime.start();
    expect(importModule).toHaveBeenCalledWith(expect.stringMatching(/^\/notes\/_\/plugins\/a%20plugin\/app.js\?v=/));
  });
});
