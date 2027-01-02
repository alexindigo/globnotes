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

  const lost = () => Object.assign(Error("no reply"), { code: "ERR_NETWORK" });
  const refused = status => Object.assign(Error("refused"), { response: { status } });
  const entry = path => ({ path, title: path, aliases: [] });
  const seen = store => [store.noteIndexStatus, store.notePaths];

  /** The same index, bound to the app's session or read without one. */
  async function withIndex(form, run) {
    const store = useGlobalStore(), read = form === "bound" ? vi.fn() : getNoteIndex, failed = vi.fn();
    const error = vi.spyOn(console, "error").mockImplementation((_message, cause) => failed(cause));
    let session = "first";
    const index = form === "bound" && createIdentityNoteIndex({ sessionKey: () => session, canRead: () => true, store, read, failed, subscribeChanges: () => () => {} });
    const unbind = index ? bindNoteIndex(index) : () => {};
    if (index) index.setSession(session);
    try { await run({ store, read, failed, index, become(next) { session = next; index.setSession(next); } }); }
    finally { error.mockRestore(); unbind(); await index?.dispose?.(); bindNoteIndex(null)(); }
  }

  describe.each(["bound", "legacy"])("the %s index", form => {
    it("says it is not loaded and tries again after lost replies, then shows only what was answered", () => withIndex(form, async ({ store, read, failed }) => {
      read.mockRejectedValueOnce(lost()).mockRejectedValueOnce(refused(503)).mockResolvedValueOnce([entry("a/b"), entry("c")]);
      expect(seen(store)).toEqual(["loading", []]);
      expect(await refreshNoteIndex()).toBe(false);
      expect([...seen(store), vi.getTimerCount()]).toEqual(["retrying", [], 1]);
      await vi.advanceTimersToNextTimerAsync();
      expect([...seen(store), vi.getTimerCount()]).toEqual(["retrying", [], 1]);
      await vi.advanceTimersToNextTimerAsync();
      expect([...seen(store), store.noteMeta, vi.getTimerCount()]).toEqual(["ready", ["a/b", "c"], [entry("a/b"), entry("c")], 0]);
      expect([read.mock.calls.length, failed.mock.calls]).toEqual([3, []]);
    }));

    it("keeps trying for as long as replies are lost", () => withIndex(form, async ({ store, read }) => {
      read.mockRejectedValue(lost());
      await refreshNoteIndex();
      for (let tries = 2; tries < 12; tries++) {
        await vi.advanceTimersToNextTimerAsync();
        expect([read.mock.calls.length, store.noteIndexStatus]).toEqual([tries, "retrying"]);
      }
    }));

    it("keeps the loaded index while its refresh is lost, without a word about it", () => withIndex(form, async ({ store, read, failed }) => {
      read.mockResolvedValueOnce([entry("old")]).mockRejectedValueOnce(lost()).mockResolvedValueOnce([entry("new")]);
      await refreshNoteIndex(); await refreshNoteIndex();
      expect([...seen(store), vi.getTimerCount()]).toEqual(["ready", ["old"], 1]);
      await vi.advanceTimersToNextTimerAsync();
      expect([...seen(store), failed.mock.calls]).toEqual(["ready", ["new"], []]);
    }));

    it("is ready with an empty vault", () => withIndex(form, async ({ store, read }) => {
      read.mockResolvedValueOnce([]);
      expect(await refreshNoteIndex()).toBe(true);
      expect(seen(store)).toEqual(["ready", []]);
    }));

    it.each([["a 403", () => refused(403)], ["a 404", () => refused(404)], ["an error of our own", () => TypeError("ours")]])("does not repeat %s", (_kind, error) => withIndex(form, async ({ store, read, failed }) => {
      const final = error(); read.mockRejectedValueOnce(final);
      await refreshNoteIndex();
      expect([...seen(store), vi.getTimerCount(), failed.mock.calls]).toEqual(["failed", [], 0, [[final]]]);
      read.mockResolvedValueOnce([entry("later")]);
      await refreshNoteIndex();
      expect(seen(store)).toEqual(["ready", ["later"]]);
    }));

    it.each(["success", "loss"])("a newer refresh replaces the series, and a late %s changes nothing", outcome => withIndex(form, async ({ store, read, failed }) => {
      let end; const held = new Promise((resolve, reject) => { end = outcome === "success" ? () => resolve([entry("late")]) : () => reject(lost()); });
      read.mockReturnValueOnce(held).mockResolvedValueOnce([entry("latest")]);
      const first = refreshNoteIndex(); await vi.advanceTimersByTimeAsync(0);
      expect(await refreshNoteIndex()).toBe(true);
      end(); expect(await first).toBe(false);
      expect([...seen(store), vi.getTimerCount(), failed.mock.calls]).toEqual(["ready", ["latest"], 0, []]);
    }));
  });

  it.each(["another session", "disposal"])("%s ends the repeats and clears the index", change => withIndex("bound", async ({ store, read, index, become }) => {
    read.mockResolvedValueOnce([entry("private")]).mockRejectedValueOnce(lost());
    await index.refresh(); await index.refresh();
    expect([...seen(store), vi.getTimerCount()]).toEqual(["ready", ["private"], 1]);
    if (change === "disposal") await index.dispose(); else become("second");
    expect([...seen(store), vi.getTimerCount(), read.mock.calls.length]).toEqual(["loading", [], 0, 2]);
  }));

  it("the app's index ends the repeats of a read from before it", () => withIndex("legacy", async ({ store, read }) => {
    read.mockRejectedValueOnce(lost());
    await refreshNoteIndex(); expect(vi.getTimerCount()).toBe(1);
    bindNoteIndex({ refresh() {} })();
    expect([vi.getTimerCount(), read.mock.calls.length, store.notePaths]).toEqual([0, 1, []]);
  }));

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
