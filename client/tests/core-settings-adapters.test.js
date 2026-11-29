import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { boundedMilestone as bounded } from "./helpers/bounded-milestone.js";
import { createCoreSettingsAdapters } from "../coreSettingsAdapters.js";

let adapter;
let current;
let writeBrand;
let readBrand;
const originalCreateUrl = URL.createObjectURL;
const originalRevokeUrl = URL.revokeObjectURL;
beforeEach(() => {
  window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  current = { name: "old name", accent: "#53c729", files: [] };
  writeBrand = vi.fn();
  readBrand = vi.fn();
  adapter = createCoreSettingsAdapters({
    getBrand: () => current, applyBrand: fresh => { current = fresh; },
    writable: () => true, writeBrand, readBrand,
  });
  adapter.loadBrand();
});
afterEach(() => { adapter.dispose(); URL.createObjectURL = originalCreateUrl; URL.revokeObjectURL = originalRevokeUrl; vi.useRealTimers(); });

describe("Branding unknown-outcome recovery consumers", () => {
  it("blocks both write actions after a failed receipt read and re-enables reset after review", async () => {
    const readFailed = Promise.withResolvers();
    writeBrand.mockResolvedValueOnce({ committed: true });
    readBrand.mockReturnValueOnce(readFailed.promise);
    adapter.editBrand("name", "submitted");
    expect(adapter.brandSnapshot().canReset).toBe(true);
    expect(await adapter.saveBrand()).toBe(true);
    readFailed.reject(Error("Read failed"));
    await vi.waitFor(() => expect(adapter.brandSnapshot()).toMatchObject({ busy: false, error: "Read failed" }));
    expect(adapter.brandSnapshot()).toMatchObject({ canReset: false, canSave: false, canRetry: true });
    expect(await adapter.saveBrand(true)).toBe(false);
    expect(writeBrand).toHaveBeenCalledTimes(1);
    readBrand.mockResolvedValueOnce({ ...current, name: "submitted" });
    expect(await adapter.reviewBrand()).toBe(true);
    expect(adapter.brandSnapshot()).toMatchObject({ canReset: true, canRetry: false, name: "submitted" });
  });

  it.each(["projection", "receipt", "unknown"])("a retired branding write's %s keeps a newer name edit with the original vault", async outcome => {
    const vault = ref("a"), session = ref("session-a"), themes = { a: current, b: { name: "Vault B", files: [] } };
    const sent = Promise.withResolvers(), reply = Promise.withResolvers(), publishBrand = vi.fn(fresh => { themes[vault.value] = fresh; });
    adapter.dispose();
    adapter = createCoreSettingsAdapters({ getVault: () => vault.value, sessionKey: () => session.value,
      getBrand: () => themes[vault.value], applyBrand: publishBrand, writable: () => true, writeBrand, readBrand });
    writeBrand.mockImplementationOnce(form => { sent.resolve(form); return reply.promise; });
    adapter.editBrand("name", "submitted");
    const saving = adapter.saveBrand(), committed = { ...themes.a, name: "submitted" };
    try {
      expect((await bounded(sent.promise, "branding write admitted in vault A")).get("name")).toBe("submitted");
      adapter.editBrand("name", current.name);
      session.value = "session-b"; vault.value = "b";
      expect(adapter.brandSnapshot()).toMatchObject({ name: "Vault B", dirty: false, busy: false });
      session.value = "session-a-next"; vault.value = "a";
      expect(adapter.brandSnapshot().busy).toBe(true);
      if (outcome === "unknown") reply.reject(Error("response lost"));
      else reply.resolve(outcome === "receipt" ? { committed: true } : committed);
      await saving;
      expect([publishBrand.mock.calls, readBrand.mock.calls]).toEqual([[], []]);
      expect(adapter.brandSnapshot()).toMatchObject({ name: current.name, dirty: true, canSave: false, canReset: false, canRetry: true });
      expect(adapter.hasWork()).toBe(true);
      readBrand.mockResolvedValueOnce(committed);
      expect(await adapter.reviewBrand()).toBe(true);
      expect(adapter.brandSnapshot()).toMatchObject({ name: current.name, dirty: true, canSave: true, canCancel: true });
      writeBrand.mockResolvedValueOnce(current);
      expect(await adapter.saveBrand()).toBe(true);
      expect(writeBrand.mock.calls.map(([form]) => Array.from(form))).toEqual([[["name", "submitted"]], [["name", current.name]]]);
      expect(themes).toEqual({ a: current, b: { name: "Vault B", files: [] } });
    } finally { reply.resolve(committed); await saving; }
  });
  it("rebases a receipt onto fresh branding without replacing a newer edit back to the original name", async () => {
    const original = current, fresh = { ...original, name: "submitted", accent: "#abcdef" };
    const reply = Promise.withResolvers(), started = Promise.withResolvers(), readStarted = Promise.withResolvers(), readBack = Promise.withResolvers(), applied = Promise.withResolvers();
    adapter.dispose();
    writeBrand.mockImplementation(form => { started.resolve(form); return reply.promise; });
    readBrand.mockImplementation(() => { readStarted.resolve(); return readBack.promise; });
    adapter = createCoreSettingsAdapters({ getBrand: () => current, applyBrand: value => { current = value; applied.resolve(); }, writable: () => true, writeBrand, readBrand });
    adapter.editBrand("name", fresh.name);
    const saving = adapter.saveBrand();
    try {
      expect((await bounded(started.promise, "branding write admitted")).get("name")).toBe(fresh.name);
      adapter.editBrand("name", original.name);
      reply.resolve({ committed: true });
      expect(await saving).toBe(true);
      await bounded(readStarted.promise, "branding receipt read started");
      adapter.editBrand("accent", "#112233");
      readBack.resolve(fresh);
      await bounded(applied.promise, "branding receipt projection applied");
      expect([current, adapter.brandSnapshot()]).toMatchObject([fresh, { name: original.name, accent: "#112233", dirty: true }]);
    } finally { reply.resolve({ committed: true }); readBack.resolve(fresh); }
  });

  it("keeps a picked file and fields with their vault, never in the next vault's form", async () => {
    const vault = ref("a"), session = ref("session-a"), themes = { a: current, b: { name: "Vault B", accent: "#445566", files: [] } };
    URL.createObjectURL = vi.fn(file => `blob:${file.name}`);
    URL.revokeObjectURL = vi.fn();
    adapter.dispose();
    adapter = createCoreSettingsAdapters({ getVault: () => vault.value, sessionKey: () => session.value,
      getBrand: () => themes[vault.value], applyBrand: fresh => { themes[vault.value] = fresh; }, writable: () => true, writeBrand, readBrand });
    adapter.brandSnapshot(); adapter.editBrand("name", "A draft"); adapter.chooseFile("logo", new File(["a"], "a.svg"));
    session.value = "session-b"; vault.value = "b";
    expect(adapter.brandSnapshot()).toMatchObject({ name: "Vault B", dirty: false, files: { logo: { picked: false } } });
    expect(await adapter.saveBrand()).toBe(false);
    adapter.editBrand("accent", "#778899");
    writeBrand.mockResolvedValue({ ...themes.b, accent: "#778899" });
    expect(await adapter.saveBrand()).toBe(true);
    expect(Array.from(writeBrand.mock.calls[0][0])).toEqual([["accent", "#778899"]]);
    session.value = "session-a-next"; vault.value = "a";
    expect(adapter.brandSnapshot()).toMatchObject({ name: "A draft", dirty: true, files: { logo: { picked: true } } });
  });
  it("settles its sent draft from a receipt without adopting a projection after demotion", async () => {
    const initial = current;
    let writable = true;
    adapter.dispose();
    adapter = createCoreSettingsAdapters({
      getBrand: () => current, applyBrand: fresh => { current = fresh; },
      writable: () => writable, readBrand,
      writeBrand: async form => {
        expect(form.get("name")).toBe("committed name");
        writable = false;
        return { committed: true };
      },
    });
    adapter.loadBrand();
    adapter.editBrand("name", "committed name");
    expect(await adapter.saveBrand()).toBe(true);
    expect(adapter.brandSnapshot()).toMatchObject({ dirty: false, unknown: false, name: initial.name });
    expect(readBrand).not.toHaveBeenCalled();
    expect(current).toBe(initial);
  });

  it("settles a receipt without replay and refreshes branding for a reader who lost write access", async () => {
    const original = current, fresh = { ...current, name: "committed name" };
    const started = Promise.withResolvers(), released = Promise.withResolvers(), applied = Promise.withResolvers();
    let writable = true;
    adapter.dispose();
    readBrand.mockImplementation(async () => { started.resolve(); return await released.promise; });
    writeBrand.mockImplementation(async () => { writable = false; return { committed: true }; });
    adapter = createCoreSettingsAdapters({ getBrand: () => current, applyBrand: brand => { current = brand; applied.resolve(); },
      writable: () => writable, readable: () => true, readBrand, writeBrand });
    adapter.loadBrand(); adapter.editBrand("name", fresh.name);
    try {
      expect(await adapter.saveBrand()).toBe(true);
      await started.promise;
      expect([current, adapter.brandSnapshot().dirty, adapter.brandSnapshot().unknown]).toEqual([original, false, false]);
    } finally { released.resolve(fresh); }
    await applied.promise;
    expect(current).toEqual(fresh);
    expect([adapter.brandSnapshot().name, writeBrand.mock.calls.length, readBrand.mock.calls.length]).toEqual([fresh.name, 1, 1]);
  });

  function resetFixture(namePinned = true, accentPinned = false) {
    URL.createObjectURL = vi.fn(file => `blob:${file.name}`);
    URL.revokeObjectURL = vi.fn();
    current = {
      name: "Deployment", accent: "#53c729", files: ["logo.svg", "icon.svg"],
      fields: {
        name: { source: "environment", readonly: namePinned },
        accent: { source: "environment", readonly: accentPinned },
      },
    };
    adapter.discardBrand();
    const fresh = { ...current, name: namePinned ? current.name : null, accent: accentPinned ? current.accent : null, files: [] };
    adapter.chooseFile("logo", new File(["old logo"], "before-reset-logo.svg"));
    adapter.chooseFile("icon", new File(["old icon"], "before-reset-icon.svg"));
    writeBrand.mockRejectedValueOnce(Error("reset committed; response lost"));
    return fresh;
  }

  for (const [namePinned, accentPinned] of [[true, false], [false, true], [true, true], [false, false]]) {
    it(`recognizes a lost reset from its submitted fields with name pin ${namePinned} and accent pin ${accentPinned}`, async () => {
      const fresh = resetFixture(namePinned, accentPinned);
      expect(await adapter.saveBrand(true)).toBe(false);
      const reset = writeBrand.mock.calls[0][0];
      expect(reset.has("name")).toBe(!namePinned);
      expect(reset.has("accent")).toBe(!accentPinned);
      expect(reset.get("removeLogo")).toBe("true");
      expect(reset.get("removeIcon")).toBe("true");
      readBrand.mockResolvedValue(fresh);
      expect(await adapter.reviewBrand()).toBe(true);
      const snapshot = adapter.brandSnapshot();
      expect(snapshot.name).toBe(fresh.name ?? "");
      expect(snapshot.accent).toBe(fresh.accent ?? "#38bdf8");
      expect(snapshot.files.logo.picked).toBe(false);
      expect(snapshot.files.icon.picked).toBe(false);
      expect(adapter.hasWork()).toBe(false);
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:before-reset-logo.svg");
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:before-reset-icon.svg");
      expect(writeBrand).toHaveBeenCalledTimes(1);
      adapter.chooseFile("icon", new File(["later icon"], "after-reset-icon.svg"));
      writeBrand.mockResolvedValue({ ...fresh, files: ["icon.svg"] });
      expect(await adapter.saveBrand()).toBe(true);
      const later = writeBrand.mock.calls[1][0];
      expect(later.has("logo")).toBe(false);
      expect(later.get("icon").name).toBe("after-reset-icon.svg");
      expect(later.has("name")).toBe(false);
      expect(later.has("accent")).toBe(false);
    });
  }

  for (const namePinned of [true, false]) {
    it(`keeps drafts edited after reset submission with name pin ${namePinned}`, async () => {
      const fresh = resetFixture(namePinned);
      expect(await adapter.saveBrand(true)).toBe(false);
      if (!namePinned) adapter.editBrand("name", "Newer name");
      adapter.editBrand("accent", "#112233");
      adapter.chooseFile("logo", new File(["newer logo"], "newer-logo.svg"));
      readBrand.mockResolvedValue(fresh);
      expect(await adapter.reviewBrand()).toBe(true);
      const snapshot = adapter.brandSnapshot();
      expect(snapshot.name).toBe(namePinned ? "Deployment" : "Newer name");
      expect(snapshot.accent).toBe("#112233");
      expect(snapshot.files.logo.picked).toBe(true);
      expect(snapshot.files.icon.picked).toBe(false);
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:newer-logo.svg");
      expect(adapter.hasWork()).toBe(true);
      writeBrand.mockResolvedValue({ ...fresh, accent: "#112233", files: ["logo.svg"] });
      expect(await adapter.saveBrand()).toBe(true);
      const later = writeBrand.mock.calls[1][0];
      expect(later.get("logo").name).toBe("newer-logo.svg");
      expect(later.has("icon")).toBe(false);
      expect(later.get("accent")).toBe("#112233");
      expect(later.get("name")).toBe(namePinned ? null : "Newer name");
    });
  }

  for (const incomplete of ["accent", "files"]) {
    it(`does not discard file drafts when reset read-back still has ${incomplete}`, async () => {
      const fresh = resetFixture();
      expect(await adapter.saveBrand(true)).toBe(false);
      readBrand.mockResolvedValue(incomplete === "accent" ? { ...fresh, accent: "#53c729" } : { ...fresh, files: ["logo.svg"] });
      expect(await adapter.reviewBrand()).toBe(true);
      expect(adapter.brandSnapshot().files.logo.picked).toBe(true);
      expect(adapter.brandSnapshot().files.icon.picked).toBe(true);
      expect(adapter.hasWork()).toBe(true);
      expect(writeBrand).toHaveBeenCalledTimes(1);
    });
  }

  it('r2 A24 only enables Cancel changes for a dirty settled branding owner', async () => {
    expect(adapter.brandSnapshot().canCancel).toBe(false);
    adapter.editBrand('name','edited'); expect(adapter.brandSnapshot().canCancel).toBe(true);
    adapter.discardBrand(); expect(adapter.brandSnapshot().canCancel).toBe(false);
    adapter.editBrand('name','unknown'); writeBrand.mockRejectedValue(Error('lost'));
    await adapter.saveBrand(); expect(adapter.brandSnapshot().canCancel).toBe(false);
  });
  it("recognizes a lost-response name already persisted without replaying its write", async () => {
    adapter.editBrand("name", "persisted A");
    writeBrand.mockRejectedValue(new Error("response lost"));
    expect(await adapter.saveBrand()).toBe(false);
    readBrand.mockResolvedValue({ name: "persisted A", accent: "#53c729", files: [] });
    expect(await adapter.reviewBrand(), adapter.brandSnapshot().error).toBe(true);
    expect(current.name).toBe("persisted A");
    expect(adapter.brandSnapshot().name).toBe("persisted A");
    expect(adapter.hasWork()).toBe(false);
    expect(writeBrand).toHaveBeenCalledTimes(1);
  });

  it("applies authoritative read-back while retaining newer edits for explicit retry", async () => {
    adapter.editBrand("name", "submitted A");
    writeBrand.mockRejectedValueOnce(new Error("response lost"));
    expect(await adapter.saveBrand()).toBe(false);
    adapter.editBrand("name", "newer D");
    readBrand.mockResolvedValue({ name: "submitted A", accent: "#eeaabb", files: [] });
    expect(await adapter.reviewBrand(), adapter.brandSnapshot().error).toBe(true);
    expect(current).toEqual({ name: "submitted A", accent: "#eeaabb", files: [] });
    expect(adapter.brandSnapshot().name).toBe("newer D");
    expect(adapter.brandSnapshot().accent).toBe("#eeaabb");
    expect(writeBrand).toHaveBeenCalledTimes(1);
    writeBrand.mockResolvedValue({ name: "newer D", accent: "#eeaabb", files: [] });
    expect(await adapter.reviewBrand()).toBe(true); expect(await adapter.saveBrand()).toBe(true);
    expect(writeBrand.mock.calls[1][0].get("name")).toBe("newer D");
    expect(writeBrand.mock.calls[1][0].has("accent")).toBe(false);
    expect(current.name).toBe("newer D");
  });

  it("retains an unresolved admitted write and acknowledges only its submitted version", async () => {
    vi.useFakeTimers();
    let resolve;
    writeBrand.mockReturnValue(new Promise(done => { resolve = done; }));
    adapter.editBrand("name", "submitted A");
    const saving = adapter.saveBrand();
    await vi.advanceTimersByTimeAsync(5001);
    expect(await saving).toBe(false);
    expect(adapter.brandSnapshot().busy).toBe(true);
    expect(await adapter.reviewBrand()).toBe(false);
    expect(adapter.discardBrand()).toBe(false);
    expect(writeBrand).toHaveBeenCalledTimes(1);
    adapter.editBrand("name", "newer D");
    resolve({ name: "submitted A", accent: "#53c729", files: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(current.name).toBe("submitted A");
    expect(adapter.brandSnapshot().name).toBe("newer D");
    expect(adapter.brandSnapshot().busy).toBe(false);
  });

  it("treats a server failure as potentially partial and requires actual read-back", async () => {
    adapter.editBrand("name", "submitted A");
    writeBrand.mockRejectedValue({ response: { status: 500, data: { detail: "partial persistence" } } });
    expect(await adapter.saveBrand()).toBe(false);
    expect(adapter.brandSnapshot().unknown).toBe(true);
    expect(await adapter.settle()).toBe(false);
    expect(adapter.discardBrand()).toBe(false);
    readBrand.mockResolvedValue({ name: "submitted A", accent: "#53c729", files: [] });
    expect(await adapter.reviewBrand(), adapter.brandSnapshot().error).toBe(true);
    expect(current.name).toBe("submitted A");
    expect(writeBrand).toHaveBeenCalledTimes(1);
  });

  it("bounds a stalled recovery read and retains choices without another write", async () => {
    vi.useFakeTimers();
    adapter.editBrand("name", "submitted A");
    writeBrand.mockRejectedValue(new Error("response lost"));
    expect(await adapter.saveBrand()).toBe(false);
    readBrand.mockReturnValue(new Promise(() => {}));
    let settled = false;
    const review = adapter.reviewBrand().then(result => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(5001);
    expect(settled).toBe(true);
    expect(await review).toBe(false);
    expect(adapter.brandSnapshot().name).toBe("submitted A");
    expect(adapter.brandSnapshot().unknown).toBe(true);
    expect(writeBrand).toHaveBeenCalledTimes(1);
  });
});
