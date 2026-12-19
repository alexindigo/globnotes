import { beforeEach, describe, expect, it, vi } from "vitest";
import { getNote, getNotes, updateNote } from "../api.js";
import { createNoteRenameLinks } from "../noteRenameLinks.js";
import { createSessionContext, retiredContext } from "../sessionContext.js";

vi.mock("../api.js", () => ({ getNote: vi.fn(), getNotes: vi.fn(), updateNote: vi.fn() }));
beforeEach(() => vi.clearAllMocks());
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
function fixture(overrides = {}) {
  const adapters = {
    ownsPath: vi.fn(() => false), updated: vi.fn(), failed: vi.fn(),
    search: vi.fn(async () => [{ path: "probe/source" }]),
    read: vi.fn(async () => ({ content: "[[target/old]] and [md](../target/old.md)" })),
    update: vi.fn(async () => ({})), ...overrides,
  };
  return { ...adapters, ...createNoteRenameLinks(adapters) };
}

describe("best-effort rename link traversal", () => {
  it.each(["search", "read", "update"])("retirement while %s is held stops later dispatch and live effects", async stage => {
    const pending = deferred(), reached = deferred(), lifetime = createSessionContext();
    const values = { search: [{ path: "A" }, { path: "B" }], read: { content: "[[target/old]]" }, update: {} };
    const f = fixture({ search: vi.fn(async () => values.search), read: vi.fn(async () => values.read),
      [stage]: vi.fn(() => { reached.resolve(); return pending.promise; }) });
    const completion = f.updateRenamedLinks("target/old", "target/new", lifetime.capture());
    await reached.promise;
    lifetime.advanceProjection(); pending.resolve(values[stage]); await completion;
    expect(f.search.mock.calls).toEqual([["target/old", undefined, undefined, undefined, true]]);
    expect(f.read.mock.calls).toEqual(stage === "search" ? [] : [["A"]]);
    expect(f.update.mock.calls).toEqual(stage === "update" ? [["A", "A", "[[target/new]]", "none", "[[target/old]]", "refuse"]] : []);
    expect([f.updated.mock.calls, f.failed.mock.calls]).toEqual([[], []]);
  });

  it("a vault switch during the read prevents a write even while the session remains live", async () => {
    const waiting = deferred(), reached = deferred();
    let selected = "a";
    const vault = { current: () => selected === "a" };
    const f = fixture({ read: vi.fn(() => { reached.resolve(); return waiting.promise; }) });
    const completion = f.updateRenamedLinks("target/old", "target/new", () => true, vault);
    await reached.promise;
    expect(f.read.mock.calls).toEqual([["probe/source", vault]]);
    selected = "b";
    waiting.resolve({ content: "[[target/old]]" });
    await completion;
    expect([f.update.mock.calls, f.updated.mock.calls, f.failed.mock.calls]).toEqual([[], [], []]);
  });

  it("an already retired capture dispatches nothing, even when a fresh projection exists", async () => {
    const lifetime = createSessionContext(), original = lifetime.capture(), f = fixture();
    lifetime.advanceProjection();
    await f.updateRenamedLinks("target/old", "target/new", original);
    expect([f.search.mock.calls, f.read.mock.calls, f.update.mock.calls, f.updated.mock.calls, f.failed.mock.calls]).toEqual([[], [], [], [], []]);
  });

  it("a transport retirement refusal ends silently rather than reporting failure of the committed rename", async () => {
    const f = fixture({ read: vi.fn().mockRejectedValue(retiredContext()) });
    await f.updateRenamedLinks("target/old", "target/new", createSessionContext().capture());
    expect([f.update.mock.calls, f.updated.mock.calls, f.failed.mock.calls]).toEqual([[], [], []]);
  });

  it("searches references, excludes both identities, and writes rewritten content based on the text it read", async () => {
    const f = fixture({ search: vi.fn(async () => ["target/old", "target/new", "probe/source"].map(path => ({ path }))) });
    await f.updateRenamedLinks("target/old", "target/new");
    expect(f.search).toHaveBeenCalledExactlyOnceWith("target/old", undefined, undefined, undefined, true);
    expect(f.read).toHaveBeenCalledExactlyOnceWith("probe/source");
    expect(f.update).toHaveBeenCalledExactlyOnceWith("probe/source", "probe/source", "[[target/new]] and [md](../target/new.md)",
      "none", "[[target/old]] and [md](../target/old.md)", "refuse");
    expect(f.updated).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("does not read owned aliases or rewrite unchanged content", async () => {
    const f = fixture({
      search: vi.fn(async () => [{ path: "owned" }, { path: "untouched" }]),
      ownsPath: vi.fn(path => path === "owned"), read: vi.fn(async () => ({ content: "![[target/old]] [[other]]" })),
    });
    await f.updateRenamedLinks("target/old", "target/new");
    expect(f.read).toHaveBeenCalledExactlyOnceWith("untouched");
    expect(f.update).not.toHaveBeenCalled(); expect(f.updated).not.toHaveBeenCalled();
  });

  it("rechecks live ownership after an asynchronous read", async () => {
    const pending = deferred(), aliases = new Set();
    const f = fixture({ ownsPath: path => aliases.has(path), read: vi.fn(() => pending.promise) });
    const completion = f.updateRenamedLinks("target/old", "target/new");
    await Promise.resolve();
    expect(f.read).toHaveBeenCalledExactlyOnceWith("probe/source");
    aliases.add("probe/source"); pending.resolve({ content: "[[target/old]]" }); await completion;
    expect(f.update).not.toHaveBeenCalled(); expect(f.updated).not.toHaveBeenCalled();
  });

  it("waits for each write before reading the next candidate and reports the full completed count", async () => {
    const pending = deferred();
    const f = fixture({ search: vi.fn(async () => [{ path: "A" }, { path: "B" }]), update: vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({}) });
    const completion = f.updateRenamedLinks("target/old", "target/new");
    await Promise.resolve(); await Promise.resolve();
    expect(f.read.mock.calls).toEqual([["A"]]); expect(f.updated).not.toHaveBeenCalled();
    pending.resolve({}); await completion;
    expect(f.read.mock.calls).toEqual([["A"], ["B"]]); expect(f.update).toHaveBeenCalledTimes(2);
    expect(f.updated).toHaveBeenCalledExactlyOnceWith(2);
  });

  it.each(["search", "read", "update"])("swallows %s failure, stopping the traversal without reporting success", async stage => {
    const error = new Error(stage);
    const f = fixture({ search: vi.fn(async () => [{ path: "A" }, { path: "B" }]), [stage]: vi.fn().mockRejectedValue(error) });
    await expect(f.updateRenamedLinks("target/old", "target/new")).resolves.toBeUndefined();
    expect(f.failed).toHaveBeenCalledExactlyOnceWith(error); expect(f.updated).not.toHaveBeenCalled();
    if (stage !== "search") expect(f.read).toHaveBeenCalledTimes(1);
    if (stage === "search" || stage === "read") expect(f.update).not.toHaveBeenCalled();
  });

  it("keeps partial writes but does not report aggregate success after a later failure", async () => {
    const error = new Error("second write");
    const f = fixture({ search: vi.fn(async () => [{ path: "A" }, { path: "B" }, { path: "C" }]), update: vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(error) });
    await f.updateRenamedLinks("target/old", "target/new");
    expect(f.update).toHaveBeenCalledTimes(2); expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.failed).toHaveBeenCalledWith(error); expect(f.updated).not.toHaveBeenCalled();
  });

  it("leaves a note changed since it was read and goes on with the next one", async () => {
    const stale = { response: { status: 409, data: { code: "base_stale", currentVersion: "v2" } } };
    const f = fixture({
      search: vi.fn(async () => [{ path: "A" }, { path: "B" }, { path: "C" }]),
      update: vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(stale).mockResolvedValueOnce({}),
    });
    await f.updateRenamedLinks("target/old", "target/new");
    expect(f.read.mock.calls).toEqual([["A"], ["B"], ["C"]]); expect(f.update).toHaveBeenCalledTimes(3);
    expect(f.failed).not.toHaveBeenCalled(); expect(f.updated).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("does nothing when search has no candidates", async () => {
    const f = fixture({ search: vi.fn(async () => []) });
    await f.updateRenamedLinks("old", "new");
    expect(f.read).not.toHaveBeenCalled(); expect(f.updated).not.toHaveBeenCalled();
  });

  it("binds the default transport and preserves the diagnostic failure effect", async () => {
    getNotes.mockResolvedValue([{ path: "ref" }]); getNote.mockResolvedValue({ content: "[[old]]" }); updateNote.mockResolvedValue({});
    const controller = createNoteRenameLinks({ ownsPath: () => false });
    await controller.updateRenamedLinks("old", "new");
    expect(getNotes).toHaveBeenCalledExactlyOnceWith("old", undefined, undefined, undefined, true);
    expect(getNote).toHaveBeenCalledExactlyOnceWith("ref"); expect(updateNote).toHaveBeenCalledExactlyOnceWith("ref", "ref", "[[new]]", "none", "[[old]]", "refuse");
    const error = new Error("offline"), log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      getNotes.mockRejectedValueOnce(error); await controller.updateRenamedLinks("old", "new");
      expect(log).toHaveBeenCalledExactlyOnceWith("link update failed", error);
    } finally { log.mockRestore(); }
  });
});
