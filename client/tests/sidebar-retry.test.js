import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

vi.mock("../api.js", async original => ({ ...await original(), getTree: vi.fn(), getNotes: vi.fn() }));
vi.mock("../noteIndex.js", () => ({ refreshNoteIndex: vi.fn() }));

import { TOPICS } from "../bus/index.js";
import { createConnectionLifetime, HIDDEN_GRACE_MS } from "../connectionLifetime.js";
import { createIdentitySidebarTree, createSidebarTree } from "../sidebarTree.js";

// A sidebar whose replies are lost. Every read is held until the test ends it.
const TRYING = "Your notes can't be loaded right now. Trying again...", FAILED = "Your notes could not be loaded.";
const lost = () => Object.assign(Error("no reply"), { code: "ERR_NETWORK" });
const refused = status => Object.assign(Error("refused"), { response: { status } });
const folder = path => ({ name: path.split("/").at(-1), path });
const level = (folders, notes) => ({ folders: folders.map(folder), notes });
const note = (path, lastModified = 1) => ({ path, lastModified });
const settle = () => vi.advanceTimersByTimeAsync(0);
const repeat = () => vi.advanceTimersToNextTimerAsync();

const controllers = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => { for (const controller of controllers.splice(0)) controller.dispose(); vi.useRealTimers(); });

function setup({ expanded = [], recent = false, create = createSidebarTree, ...overrides } = {}) {
  const preferences = { expandedFolders: ref(new Set(expanded)), sidebarRecent: ref(recent), sidebarVisible: ref(true), sidebarPinned: ref(false) };
  preferences.setExpandedFolders = vi.fn(value => { preferences.expandedFolders.value = new Set(value); });
  preferences.setSidebarRecent = value => { preferences.sidebarRecent.value = value; };
  const listeners = new Map(), reads = [];
  const hold = name => new Promise((resolve, reject) => reads.push({ name, resolve, reject }));
  const sidebar = create({
    preferences, notePaths: () => ["Indexed"], indexStatus: () => "ready",
    subscribe: (topic, handler) => { listeners.set(topic, handler); return () => listeners.delete(topic); },
    loadTree: path => hold(path), loadNotes: () => hold("recent"), ...overrides,
  });
  controllers.push(sidebar);
  return {
    sidebar, preferences, listeners, reads,
    asked: () => reads.map(read => read.name),
    /** Ends the reads that are on their way: `outcomes[name]` is an answer or an error. */
    async end(outcomes) {
      for (const read of reads.filter(one => !one.ended && one.name in outcomes)) {
        read.ended = true;
        const outcome = outcomes[read.name];
        if (outcome instanceof Error) read.reject(outcome); else read.resolve(outcome);
      }
      await settle();
    },
    rows: () => sidebar.snapshot().visibleRows.map(row => row.type === "folder" ? `${row.expanded ? "v" : ">"} ${row.folder.path}` : row.note.path),
    recent: () => sidebar.snapshot().recentNotes.map(row => row.path),
    texts: () => [sidebar.snapshot().filesText, sidebar.snapshot().recentText],
  };
}

describe("folders after a lost reply", () => {
  it("say so while nothing is shown, and appear by themselves", async () => {
    const s = setup(); s.sidebar.visibilityChanged(true);
    expect([s.rows(), s.texts()]).toEqual([[], [null, null]]);
    await s.end({ "": lost() });
    expect([s.rows(), s.texts(), vi.getTimerCount(), s.asked()]).toEqual([[], [TRYING, null], 1, [""]]);
    await repeat();
    expect([s.texts(), vi.getTimerCount(), s.asked()]).toEqual([[TRYING, null], 0, ["", ""]]);
    await s.end({ "": level(["A"], ["Note"]) });
    expect([s.rows(), s.texts(), vi.getTimerCount()]).toEqual([["> A", "Note"], [null, null], 0]);
  });

  it.each([["a 403", () => refused(403)], ["an error of our own", () => TypeError("ours")]])("are final after %s", async (_kind, error) => {
    const s = setup(); s.sidebar.visibilityChanged(true);
    await s.end({ "": error() });
    expect([s.rows(), s.texts(), vi.getTimerCount()]).toEqual([[], [FAILED, null], 0]);
    s.sidebar.visibilityChanged(true); await s.end({ "": level([], ["Later"]) });
    expect([s.rows(), s.texts()]).toEqual([["Later"], [null, null]]);
  });

  it("say nothing about an empty vault", async () => {
    const s = setup(); s.sidebar.visibilityChanged(true);
    await s.end({ "": level([], []) });
    expect([s.rows(), s.texts(), vi.getTimerCount()]).toEqual([[], [null, null], 0]);
  });

  it("are asked for together, by one timer, and only those that are missing", async () => {
    const s = setup({ expanded: ["A", "B", "C"] }); s.sidebar.visibilityChanged(true);
    await s.end({ "": level(["A", "B", "C"], []), B: level([], ["B/Note"]) });
    await s.end({ A: lost() });
    expect(vi.getTimerCount()).toBe(1);
    await s.end({ C: lost() });
    // A folder without its level never looks open and empty.
    expect([s.rows(), vi.getTimerCount()]).toEqual([["> A", "v B", "B/Note", "> C"], 1]);
    await repeat();
    expect([s.asked(), vi.getTimerCount()]).toEqual([["", "A", "B", "C", "A", "C"], 0]);
    await s.end({ A: level([], ["A/Note"]), C: lost() });
    expect([s.rows(), vi.getTimerCount()]).toEqual([["v A", "A/Note", "v B", "B/Note", "> C"], 1]);
    await repeat(); await s.end({ C: level([], ["C/Note"]) });
    expect([s.rows(), vi.getTimerCount(), s.asked().length]).toEqual([["v A", "A/Note", "v B", "B/Note", "v C", "C/Note"], 0, 7]);
  });

  it("keep what is shown until each new level is there", async () => {
    const s = setup({ expanded: ["A", "Gone"] }); s.sidebar.visibilityChanged(true);
    await s.end({ "": level(["A", "Gone"], ["Old"]), A: level([], ["A/Old"]), Gone: level([], ["Gone/Note"]) });
    const before = s.rows();
    for (const topic of [TOPICS.NOTE_CREATE, TOPICS.NOTE_RENAME, TOPICS.NOTE_DELETE]) {
      s.listeners.get(topic)({});
      expect(s.rows()).toEqual(before);
    }
    await s.end({ "": lost(), A: level([], ["A/New"]), Gone: refused(404) });
    expect([s.rows(), s.texts(), vi.getTimerCount()]).toEqual([["v A", "A/New", "v Gone", "Gone/Note", "Old"], [null, null], 1]);
    await repeat(); expect(s.asked().at(-1)).toBe("");
    await s.end({ "": level(["A"], ["New"]) });
    expect([s.rows(), vi.getTimerCount()]).toEqual([["v A", "A/New", "New"], 0]);
  });

  it("start over with a change, and older replies change nothing", async () => {
    const s = setup(); s.sidebar.visibilityChanged(true);
    await s.end({ "": lost() }); expect(vi.getTimerCount()).toBe(1);
    s.listeners.get(TOPICS.NOTE_CREATE)({});
    expect([s.texts(), vi.getTimerCount(), s.asked()]).toEqual([[TRYING, null], 0, ["", ""]]);
    s.listeners.get(TOPICS.NOTE_CREATE)({});
    s.reads[2].resolve(level([], ["Newest"])); await settle();
    s.reads[1].reject(lost()); await settle();
    expect([s.rows(), s.texts(), vi.getTimerCount()]).toEqual([["Newest"], [null, null], 0]);
  });

  it("wait while the page is hidden", async () => {
    const lifetime = createConnectionLifetime(), s = setup({ lifetime, recent: true }); s.sidebar.visibilityChanged(true);
    lifetime.setVisible(false); await vi.advanceTimersByTimeAsync(HIDDEN_GRACE_MS);
    await s.end({ "": lost(), recent: lost() });
    expect([s.asked(), vi.getTimerCount()]).toEqual([["", "recent"], 0]);
    lifetime.setVisible(true); expect(vi.getTimerCount()).toBe(2);
    await repeat(); await repeat();
    expect(s.asked().toSorted()).toEqual(["", "", "recent", "recent"]);
  });
});

describe("opening a folder whose level is lost", () => {
  async function opened() {
    const s = setup(); s.sidebar.visibilityChanged(true);
    await s.end({ "": level(["A"], []) });
    s.sidebar.toggleFolder("A"); await s.end({ A: lost() });
    expect([s.rows(), s.preferences.setExpandedFolders.mock.calls, vi.getTimerCount()]).toEqual([["> A"], [], 1]);
    return s;
  }

  it("leaves it closed until the level is there, then opens it with its content", async () => {
    const s = await opened();
    await repeat(); expect(s.rows()).toEqual(["> A"]);
    await s.end({ A: level([], ["A/Note"]) });
    expect([s.rows(), [...s.preferences.expandedFolders.value], vi.getTimerCount()]).toEqual([["v A", "A/Note"], ["A"], 0]);
  });

  it.each(["a second click", "Collapse all"])("doesn't open it after %s", async change => {
    const s = await opened();
    await repeat();
    if (change === "a second click") s.sidebar.toggleFolder("A"); else s.sidebar.collapseAll();
    await s.end({ A: level([], ["A/Note"]) });
    expect([s.rows(), [...s.preferences.expandedFolders.value]]).toEqual([["> A"], []]);
  });

  it("asks for nothing more once the user closed it", async () => {
    const s = await opened();
    s.sidebar.toggleFolder("A"); await repeat();
    expect([s.asked(), vi.getTimerCount(), s.rows()]).toEqual([["", "A"], 0, ["> A"]]);
  });

  it("opens one that was left open earlier with the first click", async () => {
    const s = setup({ expanded: ["A"] }); s.sidebar.visibilityChanged(true);
    await s.end({ "": level(["A"], []), A: lost() });
    s.sidebar.toggleFolder("A"); await s.end({ A: level([], ["A/Note"]) });
    expect([s.rows(), vi.getTimerCount()]).toEqual([["v A", "A/Note"], 0]);
  });

  it("stays closed after a refusal, and the next click asks again", async () => {
    const s = setup(); s.sidebar.visibilityChanged(true);
    await s.end({ "": level(["A"], []) });
    s.sidebar.toggleFolder("A"); await s.end({ A: refused(403) });
    expect([s.rows(), vi.getTimerCount()]).toEqual([["> A"], 0]);
    s.sidebar.toggleFolder("A"); await s.end({ A: level([], ["A/Note"]) });
    expect(s.rows()).toEqual(["v A", "A/Note"]);
  });

  it("reads an open folder anew when it was closed during a lost refresh", async () => {
    const s = setup({ expanded: ["A"] }); s.sidebar.visibilityChanged(true);
    await s.end({ "": level(["A"], []), A: level([], ["A/Old"]) });
    s.listeners.get(TOPICS.NOTE_CREATE)({}); await s.end({ "": level(["A"], []), A: lost() });
    expect(s.rows()).toEqual(["v A", "A/Old"]);
    s.sidebar.toggleFolder("A"); s.sidebar.toggleFolder("A");
    expect(s.rows()).toEqual(["> A"]);
    await s.end({ A: level([], ["A/New"]) });
    expect(s.rows()).toEqual(["v A", "A/New"]);
  });
});

describe("Recent after a lost reply", () => {
  it("says so while nothing is shown, and appears by itself", async () => {
    const s = setup({ recent: true }); s.sidebar.visibilityChanged(true);
    await s.end({ "": level([], ["Note"]), recent: lost() });
    expect([s.recent(), s.texts(), vi.getTimerCount()]).toEqual([[], [null, TRYING], 1]);
    await repeat(); await s.end({ recent: [note("Older", 1), note("Newer", 2)] });
    expect([s.recent(), s.texts(), vi.getTimerCount()]).toEqual([["Newer", "Older"], [null, null], 0]);
  });

  it("is final after a refusal", async () => {
    const s = setup({ recent: true }); s.sidebar.visibilityChanged(true);
    await s.end({ "": level([], []), recent: refused(403) });
    expect([s.recent(), s.texts(), vi.getTimerCount()]).toEqual([[], [null, FAILED], 0]);
  });

  it.each([["lost", lost, 1], ["refused", () => refused(403), 0]])("keeps its entries when their refresh is %s", async (_kind, error, timers) => {
    const s = setup({ recent: true }); s.sidebar.visibilityChanged(true);
    await s.end({ "": level([], []), recent: [note("Old")] });
    s.listeners.get(TOPICS.NOTE_CREATE)({}); await s.end({ "": level([], []), recent: error() });
    expect([s.recent(), s.texts(), vi.getTimerCount()]).toEqual([["Old"], [null, null], timers]);
  });

  it("says nothing about a vault without notes", async () => {
    const s = setup({ recent: true }); s.sidebar.visibilityChanged(true);
    await s.end({ "": level([], []), recent: [] });
    expect([s.recent(), s.texts()]).toEqual([[], [null, null]]);
  });

  it("is not asked for again once it is switched off", async () => {
    const s = setup({ recent: true }); s.sidebar.visibilityChanged(true);
    await s.end({ "": level([], []), recent: lost() });
    s.sidebar.toggleRecent(); await vi.runAllTimersAsync();
    expect([s.asked(), vi.getTimerCount()]).toEqual([["", "recent"], 0]);
  });
});

describe("another session or vault", () => {
  function inSession(options) {
    const key = ref("first");
    return { key, ...setup({ recent: true, expanded: ["A"], create: createIdentitySidebarTree, session: { key: () => key.value }, ...options }) };
  }

  it("clears every list at once and reads its own", async () => {
    const s = inSession(); s.sidebar.visibilityChanged(true);
    await s.end({ "": level(["A"], ["Private"]), A: level([], ["A/Private"]), recent: [note("Private")] });
    expect([s.rows(), s.recent()]).toEqual([["v A", "A/Private", "Private"], ["Private"]]);
    s.key.value = "second";
    expect([s.rows(), s.recent(), s.asked().slice(3)]).toEqual([[], [], ["", "A", "recent"]]);
    await s.end({ "": level(["A"], ["Own"]), A: level([], []), recent: [note("Own")] });
    expect([s.rows(), s.recent()]).toEqual([["v A", "Own"], ["Own"]]);
  });

  it("asks for nothing without a session", async () => {
    const s = inSession(); s.sidebar.visibilityChanged(true);
    await s.end({ "": level([], ["Private"]), A: lost(), recent: lost() });
    s.key.value = null;
    expect([s.rows(), s.recent(), s.texts(), vi.getTimerCount(), s.asked().length]).toEqual([[], [], [null, null], 0, 3]);
  });

  it.each(["answer", "loss"])("ends the repeats and ignores a late %s", async outcome => {
    const s = inSession(); s.sidebar.visibilityChanged(true); s.sidebar.toggleFolder("B");
    const old = [...s.reads];
    s.key.value = "second";
    for (const read of old) { if (outcome === "answer") read.resolve(read.name === "recent" ? [note("Private")] : level([], ["Private"])); else read.reject(lost()); }
    await settle();
    expect([s.rows(), s.recent(), s.texts(), vi.getTimerCount(), [...s.preferences.expandedFolders.value]]).toEqual([[], [], [null, null], 0, ["A"]]);
  });

  it("keeps the open note marked and the filter as it is", async () => {
    const s = inSession(); s.sidebar.visibilityChanged(true);
    s.sidebar.setActivePath("Note"); s.sidebar.toggleFilter(); s.sidebar.setFilterText("word");
    s.key.value = "second";
    expect(s.sidebar.snapshot()).toMatchObject({ activePath: "Note", filterVisible: true, filterText: "word" });
  });
});

it("a closed sidebar view ends every repeat", async () => {
  const s = setup({ recent: true, expanded: ["A"] }); s.sidebar.visibilityChanged(true);
  await s.end({ "": lost(), A: lost(), recent: lost() });
  expect(vi.getTimerCount()).toBe(2);
  s.sidebar.dispose();
  expect([vi.getTimerCount(), s.asked().length]).toEqual([0, 3]);
});
