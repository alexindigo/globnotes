// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { ref } from "vue";
import { createIdentityQuickAccess } from "../quickAccess.js";
import { createIdentitySearchResults } from "../searchResults.js";
import { browseIdentity } from "./helpers/browse-identity.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const cleanups = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });
const files = [{ oldPath: "Old", newPath: "New" }, { oldPath: "Second", newPath: "Next" }];

function setup(kind, mode) {
  const loadNotes = vi.fn().mockResolvedValue([{ path: "Private", title: "Private", score: 1 }]);
  const rewrite = vi.fn().mockResolvedValue(undefined);
  const identity = browseIdentity({ loadNotes, rewrite, mode });
  const release = identity.bind();
  const reportError = vi.fn(), toast = { add: vi.fn() }, publish = vi.fn();
  const adapters = { session: identity.session, reportError, toast };
  const openSearch = () => createIdentitySearchResults({
    ...adapters, query: () => ({ searchTerm: "*" }), preferences: { includeNested: ref(true) },
    rewriteFiles: JSON.stringify(files), publish,
  });
  const controller = kind === "Home"
    ? createIdentityQuickAccess({ ...adapters, getTarget: identity.target,
      config: () => ({ quickAccessTerm: "*", quickAccessLimit: 4 }) })
    : openSearch();
  cleanups.push(async () => { await controller.dispose(); release(); await identity.close(); });
  const rows = () => controller.snapshot()[kind === "Home" ? "notes" : "results"].map(row => row.path);
  return { ...identity, controller, loadNotes, rewrite, reportError, toast, publish, rows, openSearch };
}

describe.each([["Home", "root"], ["Home", "named"], ["Search", "root"], ["Search", "named"]])("%s browsing (%s)", (kind, mode) => {
  it.each(["success", "failure"])("withdraws synchronously and fences held %s across renewal", async outcome => {
    const s = setup(kind, mode), held = deferred(), entered = deferred();
    try {
      await s.controller.init();
      expect(s.rows()).toEqual(["Private"]);
      s.loadNotes.mockImplementationOnce(() => { entered.resolve(); return held.promise; });
      const pending = s.controller.init(); await entered.promise;
      expect(s.retire()).toBe(true);
      expect(s.session.snapshot().capabilities.canRead).toBe(true);
      expect(s.rows()).toEqual([]);
      expect(s.controller.snapshot().load).toEqual({ status: "loading" });
      s.loadNotes.mockResolvedValue([{ path: "Renewed" }]);
      s.renew(mode === "named" ? { vaultId: "renewed" } : {}); await flushPromises();
      expect(s.rows()).toEqual(["Renewed"]);
      if (outcome === "success") held.resolve([{ path: "Late private" }]);
      else held.reject(new Error("retired read"));
      await pending;
      expect(s.rows()).toEqual(["Renewed"]);
      expect(s.reportError).not.toHaveBeenCalled();
      const firstVault = mode === "named" ? "fixture" : "globnotes";
      const currentVault = mode === "named" ? "renewed" : "globnotes";
      expect(s.loadNotes.mock.calls.map(([params, headers]) => [params.vault, headers.Authorization]))
        .toEqual([[firstVault, "Bearer original"], [firstVault, "Bearer original"], [currentVault, "Bearer replacement"]]);
    } finally { held.resolve([]); }
  });

  it("withdraws existing rows when a real config outage retires the session", async () => {
    const s = setup(kind, mode);
    await s.controller.init();
    expect(s.rows()).toEqual(["Private"]);
    expect(await s.session.refresh()).toBe(false);
    expect(s.session.key()).toBeNull();
    expect(s.rows()).toEqual([]);
    await s.controller.init();
    expect(s.loadNotes).toHaveBeenCalledTimes(1);
  });

  it("retires on capability-only loss and loads fresh rows when reading returns", async () => {
    const s = setup(kind, mode);
    await s.controller.init();
    s.projection.value.capabilities.canRead = false;
    expect(s.rows()).toEqual([]);
    await s.controller.init();
    expect(s.loadNotes).toHaveBeenCalledTimes(1);
    s.loadNotes.mockResolvedValue([{ path: "Fresh" }]);
    s.projection.value.capabilities.canRead = true; await flushPromises();
    expect(s.rows()).toEqual(["Fresh"]);
  });
});

describe("identity Search rewrite selection", () => {
  it.each(["renewal", "canEdit", "canRead"])("never revives an old selection after %s", async change => {
    const s = setup("Search", "named");
    expect(s.controller.snapshot().rewriteFiles).toEqual(files);
    if (change === "renewal") { s.retire(); s.renew(); }
    else {
      s.projection.value.capabilities[change] = false;
      expect(s.controller.snapshot().rewriteFiles).toEqual([]);
      s.projection.value.capabilities[change] = true;
    }
    await flushPromises();
    await s.controller.fixSingleRef(files[0]);
    await s.controller.fixAllRefs();
    expect(s.controller.snapshot().rewriteFiles).toEqual([]);
    expect(s.rewrite).not.toHaveBeenCalled();
    expect(s.publish).not.toHaveBeenCalled();
    expect(s.toast.add).not.toHaveBeenCalled();
  });

  it("joins an admitted rewrite without publishing or continuing after retirement", async () => {
    const s = setup("Search", "named"), held = deferred(), entered = deferred();
    try {
      s.rewrite.mockImplementationOnce(() => { entered.resolve(); return held.promise; });
      const pending = s.controller.fixAllRefs(); await entered.promise;
      s.retire(); s.renew({ vaultId: "renewed" }); held.resolve(); await pending;
      expect(s.rewrite).toHaveBeenCalledExactlyOnceWith(
        { old_path: "Old", new_path: "New", vault: "fixture" }, { Authorization: "Bearer original" },
      );
      expect(s.publish).not.toHaveBeenCalled();
      expect(s.toast.add).not.toHaveBeenCalled();
      expect(s.controller.snapshot().rewriteFiles).toEqual([]);
    } finally { held.resolve(); }
  });

  it("does not dispatch a queued read under replacement credentials", async () => {
    const s = setup("Search", "named");
    const pending = s.controller.init(); s.retire(); await pending;
    expect(s.loadNotes).not.toHaveBeenCalled();
    expect(s.reportError).not.toHaveBeenCalled();
  });

  it("allows a fresh mounted selection to rewrite under the renewed vault", async () => {
    const s = setup("Search", "named");
    s.retire(); s.renew({ vaultId: "renewed" });
    const fresh = s.openSearch();
    try {
      await fresh.fixSingleRef(fresh.snapshot().rewriteFiles[0]);
      expect(s.rewrite).toHaveBeenCalledExactlyOnceWith(
        { old_path: "Old", new_path: "New", vault: "renewed" }, { Authorization: "Bearer replacement" },
      );
      expect(fresh.snapshot().rewriteFiles).toEqual([files[1]]);
      expect(s.publish).toHaveBeenCalledTimes(1);
      expect(s.toast.add).toHaveBeenCalledWith(expect.objectContaining({ summary: "Fixed" }));
    } finally { await fresh.dispose(); }
  });
});
