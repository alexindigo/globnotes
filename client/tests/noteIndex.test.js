// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({
  getNoteIndex: vi.fn(),
}));

import { createPinia, setActivePinia } from "pinia";
import { getNoteIndex } from "../api.js";
import { publish, TOPICS } from "../bus/index.js";
import { useGlobalStore } from "../globalStore.js";
import { bindNoteIndex, createIdentityNoteIndex, refreshNoteIndex } from "../noteIndex.js";

describe("refreshNoteIndex", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
    getNoteIndex.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("retries the bound read at one second and publishes only the confirmed entries", async () => {
    const entry = { path: "again", title: "Again", aliases: [] };
    const read = vi.fn().mockRejectedValueOnce(Error("unavailable")).mockResolvedValueOnce([entry]);
    const store = useGlobalStore(), index = createIdentityNoteIndex({ sessionKey: () => "current", canRead: () => true, store, read, subscribeChanges: () => () => {} });
    const unbind = bindNoteIndex(index); index.setSession("current");
    try {
      const refreshed = refreshNoteIndex();
      await vi.advanceTimersByTimeAsync(999);
      expect([read.mock.calls, store.notePaths]).toEqual([[[]], []]);
      await vi.advanceTimersByTimeAsync(1);
      expect(await refreshed).toBe(true);
      expect([read.mock.calls, store.notePaths, store.noteMeta]).toEqual([[[], []], ["again"], [entry]]);
    } finally { unbind(); await index.dispose(); }
  });

  it.each(["retirement", "new refresh", "disposal"])("cancels the bound retry timer on %s", async change => {
    const store = useGlobalStore(); let session = "first";
    const read = vi.fn().mockRejectedValueOnce(Error("unavailable")).mockResolvedValue([{ path: "latest" }]);
    const index = createIdentityNoteIndex({ sessionKey: () => session, canRead: () => true, store, read, subscribeChanges: () => () => {} });
    index.setSession(session);
    try {
      const first = index.refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect([read.mock.calls, store.notePaths, vi.getTimerCount()]).toEqual([[[]], [], 1]);
      if (change === "new refresh") expect(await index.refresh()).toBe(true);
      if (change === "retirement") { session = "next"; index.setSession(session); }
      if (change === "disposal") await index.dispose();
      expect(await first).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect([read.mock.calls, store.notePaths]).toEqual(change === "new refresh" ? [[[], []], ["latest"]] : [[[]], []]);
    } finally { await index.dispose(); }
  });

  it("retries on failure and populates the store on success", async () => {
    getNoteIndex
      .mockRejectedValueOnce(new Error("boom"))
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce([
        { path: "a/b", title: "b", aliases: [] },
        { path: "c", title: "c", aliases: [] },
      ]);
    const store = useGlobalStore();
    const p = refreshNoteIndex();
    await vi.runAllTimersAsync();
    await p;
    expect(getNoteIndex).toHaveBeenCalledTimes(3);
    expect(store.notePaths).toEqual(["a/b", "c"]);
    expect(store.noteMeta).toHaveLength(2);
  });

  it("gives up after retries and leaves the list empty", async () => {
    getNoteIndex.mockRejectedValue(new Error("boom"));
    const store = useGlobalStore();
    const p = refreshNoteIndex();
    await vi.runAllTimersAsync();
    await p;
    // initial attempt + 3 retries
    expect(getNoteIndex).toHaveBeenCalledTimes(4);
    expect(store.notePaths).toEqual([]);
  });

  it("keeps previously loaded titles when all retries fail", async () => {
    getNoteIndex.mockRejectedValue(new Error("boom"));
    const store = useGlobalStore();
    store.notePaths = ["existing/note"];
    const p = refreshNoteIndex();
    await vi.runAllTimersAsync();
    await p;
    expect(store.notePaths).toEqual(["existing/note"]);
  });

  it("prunes recents against the fresh index on refresh (delete path)", async () => {
    getNoteIndex.mockResolvedValue([
      { path: "a", title: "a", aliases: [] },
      { path: "c", title: "c", aliases: [] },
    ]);
    const store = useGlobalStore();
    store.recentlyOpened = ["a", "b", "c"];
    await refreshNoteIndex();
    expect(store.recentlyOpened).toEqual(["a", "c"]);
  });

  it("bumps renames to the front of recentlyOpened", () => {
    getNoteIndex.mockResolvedValue([]);
    const store = useGlobalStore();
    store.recentlyOpened = ["a", "b", "c"];
    publish(TOPICS.NOTE_RENAME, { oldPath: "b", newPath: "b2" });
    expect(store.recentlyOpened).toEqual(["b2", "a", "c"]);
  });

  it("ignores renames of notes not in recents", () => {
    getNoteIndex.mockResolvedValue([]);
    const store = useGlobalStore();
    store.recentlyOpened = ["a", "c"];
    publish(TOPICS.NOTE_RENAME, { oldPath: "b", newPath: "b2" });
    expect(store.recentlyOpened).toEqual(["a", "c"]);
  });
});
