import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ createNote: vi.fn(), updateNote: vi.fn(), previewRename: vi.fn(), getNote: vi.fn(), getNotes: vi.fn() }));

import { createNote, updateNote, previewRename } from "../api.js";
import { TOPICS } from "../bus/index.js";
import { createNoteSaveOwner } from "../noteSaveOwner.js";
import { createNoteRenameLinks } from "../noteRenameLinks.js";
import { createSessionContext } from "../sessionContext.js";

const owners = [];
beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks(); });
afterEach(() => { owners.splice(0).forEach(owner => owner.dispose()); vi.useRealTimers(); });
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = () => vi.advanceTimersByTimeAsync(0);

function fixture(overrides = {}, useDefaults = false) {
  const current = { note: { path: "P", content: "old" }, isNewNote: false,
    requestedPath: "P", contentRevision: 0, pathRevision: 0 };
  let buffer = "old";
  let owner;
  const sent = [];
  const transport = kind => vi.fn((...args) => {
    const request = { ...deferred(), kind, args };
    sent.push(request);
    return request.promise;
  });
  const adapters = {
    ownerId: "owner",
    getState: () => current,
    getBuffer: () => buffer,
    isContentChanged: () => {
      const queue = owner.state().queue;
      return queue.unresolved || owner.contentNeedsSave();
    },
    applyNote: vi.fn(result => { current.note = result; }),
    applyPath: vi.fn(path => { current.requestedPath = path; }),
    applyContentAcknowledgement: vi.fn(content => { buffer = content; }),
    restoreContent: vi.fn(content => { buffer = content; }),
    publishTitle: vi.fn(), setMovedFiles: vi.fn(),
    urlSync: { canonicalSaveRoute: vi.fn(async () => {}) },
    updateRenamedLinks: vi.fn(),
    drafts: { clear: vi.fn(), clearAcknowledged: vi.fn() },
    requestDecision: vi.fn(async () => "cancel"), closeNote: vi.fn(),
    saveEditorPreference: vi.fn(), changed: vi.fn(), refreshDirtyState: vi.fn(),
    invalid: vi.fn(), held: vi.fn(), failed: vi.fn(), publish: vi.fn(),
    create: transport("create"), update: transport("update"), preview: vi.fn(async () => []),
    ...overrides,
  };
  if (useDefaults) {
    createNote.mockImplementation(adapters.create);
    updateNote.mockImplementation(adapters.update);
    previewRename.mockImplementation(adapters.preview);
    delete adapters.create; delete adapters.update; delete adapters.preview;
  }
  owner = createNoteSaveOwner(adapters);
  owners.push(owner);
  function edit(content, path) {
    buffer = content; current.contentRevision++;
    if (path !== undefined) { current.requestedPath = path; current.pathRevision++; }
  }
  async function ack(index, path = "P", content = sent[index].args[2], extra = {}) {
    sent[index].resolve({ path, content, ...extra });
    await flush();
  }
  return { owner, current, adapters, sent, edit, ack, buffer: () => buffer };
}

describe("save owner submission and acknowledgement", () => {
  it("reads the admitted path for route departure before and after a rename", async () => {
    const f = fixture();
    expect(f.owner.admittedPath()).toBeUndefined();
    f.owner.start();
    expect(f.owner.admittedPath()).toBe("P");
    f.edit("old", "Q");
    expect(f.owner.admittedPath()).toBe("P");
    expect(f.owner.rename()).toBe(true);
    expect(f.owner.admittedPath()).toBe("Q");
    await flush();
    await f.ack(0, "Q");
    expect(f.owner.admittedPath()).toBe("Q");
  });

  it("has no admitted path for a new note before its first submission", () => {
    const f = fixture();
    f.current.isNewNote = true;
    f.owner.start();
    expect(f.owner.admittedPath()).toBeUndefined();
  });

  it("a bare preview 401 is known unsent and retries the original rename after cancelled sign-in is reopened", async () => {
    const cancelled = deferred(), accepted = deferred();
    const requestAuthentication = vi.fn().mockReturnValueOnce(cancelled.promise).mockReturnValueOnce(accepted.promise);
    const preview = vi.fn().mockRejectedValueOnce({ response: { status: 401 } }).mockResolvedValue([]);
    const f = fixture({ requestAuthentication, preview }); f.owner.start(); f.edit("A", "folder/P");
    f.owner.rename(); await flush();
    const submissionId = f.owner.queueState().active.submissionId;
    expect(f.owner.queueState().failure).toMatchObject({ phase: "preparing", certainty: "known-unsent", authenticationRequired: true });
    expect(requestAuthentication).toHaveBeenCalledTimes(1); expect(f.sent).toHaveLength(0);
    cancelled.resolve(false); await flush();
    f.owner.save(); await flush(); expect(requestAuthentication).toHaveBeenCalledTimes(2);
    accepted.resolve(true); await flush();
    expect(preview).toHaveBeenCalledTimes(2);
    expect(f.owner.queueState().active.submissionId).toBe(submissionId);
    expect(f.sent[0].args).toEqual(["P", "folder/P", "A", "none", "old"]);
    await f.ack(0, "folder/P"); expect(f.owner.queueState().unresolved).toBe(false);
  });
  it.each(["save", "rename"])("newer %s queued for authentication keeps its held receipt without the non-recovering error notification", async intent => {
    const login = deferred(), f = fixture({ requestAuthentication: () => login.promise });
    f.owner.start(); f.edit("A"); f.owner.save(); await flush();
    f.sent[0].reject({ response: { status: 401, data: { code: "credentials_refused" } } }); await flush();
    f.edit("B", intent === "rename" ? "Q" : undefined);
    const receipt = intent === "rename" ? (f.owner.rename(), null) : f.owner.save();
    if (receipt) expect(receipt.held).toBe(true);
    expect(f.owner.queueState().queued).toHaveLength(1);
    expect(f.adapters.held).not.toHaveBeenCalled();
    login.resolve(true); await flush(); await f.ack(1);
    expect(f.sent[2].args).toEqual(["P", intent === "rename" ? "Q" : "P", "B", "none", "A"]);
    await f.ack(2, intent === "rename" ? "Q" : "P"); expect(f.owner.queueState().unresolved).toBe(false);
  });
  it("a known 401 retains the exact FIFO job and base, then retries after in-place sign-in", async () => {
    const login = deferred(), requestAuthentication = vi.fn(() => login.promise), authenticationRequired = vi.fn();
    const f = fixture({ requestAuthentication, authenticationRequired }); f.owner.start();
    f.edit("A"); const receipt = f.owner.save(); await flush();
    f.edit("B"); f.owner.save(); f.edit("C");
    f.sent[0].reject({ response: { status: 401, data: { code: "credentials_refused" } } }); await flush();
    expect(requestAuthentication).toHaveBeenCalledTimes(1);
    expect(authenticationRequired).toHaveBeenCalledTimes(1);
    expect(f.adapters.failed).not.toHaveBeenCalled();
    expect(f.owner.queueState()).toMatchObject({ status: "paused", failure: { authenticationRequired: true } });
    expect(f.sent).toHaveLength(1); expect(f.buffer()).toBe("C");
    login.resolve(true); await flush();
    expect(f.sent[1].args).toEqual(f.sent[0].args);
    expect(f.owner.queueState().active.submissionId).toBe(receipt.submissionId);
    await f.ack(1, "P.conflict-copy", "A", { saveResult: { status: "conflict" } });
    expect(await receipt.completion).toMatchObject({ status: "acknowledged" });
    expect(f.sent[2].args).toEqual(["P.conflict-copy", "P.conflict-copy", "B", "none", "A"]);
    await f.ack(2, "P.conflict-copy", "B");
    expect(f.buffer()).toBe("C"); expect(f.owner.contentNeedsSave()).toBe(true);
  });
  it("cancelled sign-in retains unsaved work and a later Save reopens sign-in", async () => {
    const login = deferred(), again = deferred();
    const requestAuthentication = vi.fn().mockReturnValueOnce(login.promise).mockReturnValueOnce(again.promise);
    const f = fixture({ requestAuthentication }); f.owner.start(); f.edit("A"); f.owner.save(); await flush();
    f.sent[0].reject({ response: { status: 401, data: { code: "credentials_refused" } } }); await flush();
    login.resolve(false); await flush();
    expect(f.owner.queueState().unresolved).toBe(true); expect(f.buffer()).toBe("A"); expect(f.sent).toHaveLength(1);
    f.owner.save(); await flush(); expect(requestAuthentication).toHaveBeenCalledTimes(2);
    again.resolve(true); await flush(); expect(f.sent).toHaveLength(2);
    await f.ack(1); expect(f.owner.queueState().unresolved).toBe(false);
  });
  it.each(["dispose", "discard", "replace"])("late sign-in cannot replay a retired job (%s)", async retirement => {
    const login = deferred(), f = fixture({ requestAuthentication: () => login.promise });
    f.owner.start(); f.edit("A"); f.owner.save(); await flush();
    f.sent[0].reject({ response: { status: 401, data: { code: "credentials_refused" } } }); await flush();
    if (retirement === "dispose") f.owner.dispose();
    else if (retirement === "discard") f.owner.discard();
    else f.owner.start();
    login.resolve(true); await flush(); expect(f.sent).toHaveLength(1);
  });
  it("a bare 401 or unknown outcome is never retried after authentication", async () => {
    const requestAuthentication = vi.fn(async () => true), f = fixture({ requestAuthentication });
    f.owner.start(); f.edit("A"); f.owner.save(); await flush();
    f.sent[0].reject({ response: { status: 401 } }); await flush();
    expect(requestAuthentication).not.toHaveBeenCalled(); expect(f.sent).toHaveLength(1);
    expect(f.owner.queueState().failure.certainty).toBe("unknown");
  });
  it.each([false, true])("merged acknowledgements adopt only unchanged text and keep the correct next base (newer=%s)", async newer => {
    const f = fixture(); f.owner.start(); f.edit("A"); f.owner.save(); await flush();
    expect(f.sent[0].args[4]).toBe("old");
    if (newer) f.edit("B");
    await f.ack(0, "P", "A plus theirs", { saveResult: { status: "merged" } });
    expect(f.buffer()).toBe(newer ? "B" : "A plus theirs");
    expect(f.owner.contentNeedsSave()).toBe(newer);
    if (!newer) f.edit("C");
    f.owner.save(); await flush();
    expect(f.sent[1].args[4]).toBe(newer ? "A" : "A plus theirs");
    expect(f.owner.queueState().rebaseConflict).toBe(false);
  });
  it.each(["clean", "typing", "queued"])("conflict adopts the copy and preserves newer work (%s)", async mode => {
    const f = fixture(); f.owner.start(); f.edit("A"); f.owner.save(); await flush();
    if (mode !== "clean") f.edit("B");
    if (mode === "queued") { f.owner.save(); f.edit("C"); f.owner.save(); }
    const snapshot = f.owner.queueState().active.snapshot;
    await f.ack(0, "P.conflict-copy", "A", { saveResult: { status: "conflict", conflictCopyPath: "P.conflict-copy" } });
    expect(f.current.note.path).toBe("P.conflict-copy");
    expect(f.buffer()).toBe(mode === "clean" ? "A" : mode === "typing" ? "B" : "C");
    expect(f.adapters.urlSync.canonicalSaveRoute).toHaveBeenCalledWith(snapshot, "P.conflict-copy", expect.any(Function));
    expect(f.adapters.publish).toHaveBeenCalledWith(TOPICS.NOTE_CREATE, { path: "P.conflict-copy" });
    expect(f.adapters.updateRenamedLinks).not.toHaveBeenCalled();
    expect(f.owner.queueState().rebaseConflict).toBe(false);
    if (mode === "typing") { expect(f.owner.contentNeedsSave()).toBe(true); f.owner.save(); await flush(); }
    if (mode !== "clean") {
      expect(f.sent[1].args).toEqual(["P.conflict-copy", "P.conflict-copy", "B", "none", "A"]);
      let settled = false; const departure = f.owner.settle().then(value => { settled = value; }); await flush();
      expect(settled).toBe(false);
      await f.ack(1, "P.conflict-copy", "B");
      if (mode === "queued") {
        expect(f.sent[2].args).toEqual(["P.conflict-copy", "P.conflict-copy", "C", "none", "B"]);
        expect(settled).toBe(false); await f.ack(2, "P.conflict-copy", "C");
      }
      await departure; expect(settled).toBe(true);
    }
    expect(f.owner.contentNeedsSave()).toBe(false);
  });
  it("explicit Discard after a merge starts later edits from the actual merged acknowledgement", async () => {
    const f = fixture(); f.owner.start(); f.edit("A"); f.owner.save(); await flush(); f.edit("B");
    await f.ack(0, "P", "A plus theirs", { saveResult: { status: "merged" } });
    expect(f.owner.discard()).toBe(true); expect(f.buffer()).toBe("A plus theirs");
    f.edit("C based on merged content"); f.owner.save(); await flush();
    expect(f.sent[1].args[4]).toBe("A plus theirs");
  });
  it("returning the live buffer to the merged acknowledgement aligns the base for subsequent edits", async () => {
    const f = fixture(); f.owner.start(); f.edit("A"); f.owner.save(); await flush(); f.edit("B");
    await f.ack(0, "P", "A plus theirs", { saveResult: { status: "merged" } });
    f.edit("A plus theirs"); f.owner.observeBuffer();
    expect(f.owner.contentNeedsSave()).toBe(false);
    f.edit("C based on merged content"); f.owner.save(); await flush();
    expect(f.sent[1].args[4]).toBe("A plus theirs");
  });
  it("an unchanged deleted-note recreation is admitted once, including repeated Save clicks while pending", async () => {
    const f = fixture(); f.owner.start();
    expect(f.owner.save()).toBeNull(); expect(f.owner.save(true)).not.toBeNull();
    expect(f.owner.save(true)).toBeNull(); await flush(); expect(f.sent).toHaveLength(1);
    expect(f.sent[0].args).toEqual(["P", "P", "old", "none", "old"]);
  });
  it("settlement does not invent renames before or after a queued filename intent is acknowledged", async () => {
    const f = fixture(); f.owner.start(); f.edit("A", "Q"); f.owner.rename(); f.edit("B"); f.owner.save();
    expect(f.owner.rename()).toBe(true); expect(f.owner.queueState().queued).toHaveLength(1); await flush();
    await f.ack(0, "Canonical-Q", "A");
    expect(f.owner.rename()).toBe(true); expect(f.owner.queueState().queued).toHaveLength(0);
    await f.ack(1, "Canonical-Q", "B"); expect(f.sent).toHaveLength(2);
  });
  it.each([false, true])("holds delayed rename results when newer prose exists (queued=%s)", async queued => {
    const f = fixture();
    const base = "# P\n\n![pic](assets/pic.png)\n\nBody\n";
    const returned = base.replace("assets/", "../old/assets/");
    f.owner.start(); f.edit(base, "new/P"); f.owner.rename(); await flush();
    f.edit(base + "New paragraph\n"); if (queued) f.owner.save();
    await f.ack(0, "new/P", returned);
    expect(f.buffer()).toBe(base + "New paragraph\n");
    expect(f.sent).toHaveLength(1); expect(f.owner.queueState().rebaseConflict).toBe(true);
    f.owner.save(); await flush();
    expect(f.sent[1].args).toEqual(["new/P", "new/P", base + "New paragraph\n", "none", returned]);
    await f.ack(1, "new/P");
    expect(f.current.note.content).toBe(base + "New paragraph\n");
    expect(f.owner.contentNeedsSave()).toBe(false);
  });
  it.each([false, true])("holds overlapping rename edits until explicit Save (queued=%s)", async queued => {
    const f = fixture();
    const base = "![pic](assets/pic.png)\n", mine = "![pic](uploads/other.png)\n";
    f.owner.start(); f.edit(base, "new/P"); f.owner.rename(); await flush();
    f.edit(mine); if (queued) f.owner.save();
    await f.ack(0, "new/P", "![pic](../old/assets/pic.png)\n");
    expect(f.buffer()).toBe(mine); expect(f.sent).toHaveLength(1);
    expect(f.owner.queueState().rebaseConflict).toBe(true);
    expect(f.adapters.failed).toHaveBeenCalledWith(expect.objectContaining({ code: "rename_rebase_conflict" }));
    f.owner.save(); await flush();
    expect(f.sent[1].args).toEqual(["new/P", "new/P", mine, "none", "![pic](../old/assets/pic.png)\n"]);
    await f.ack(1, "new/P");
    expect(f.current.note.content).toBe(mine);
    expect(f.owner.queueState().rebaseConflict).toBe(false);
  });
  it("holds a queued snapshot even when the live text returned to the sent base", async () => {
    const f = fixture(), base = "![pic](assets/pic.png)\n\nBody\n";
    const returned = base.replace("assets/", "../old/assets/");
    f.owner.start(); f.edit(base, "new/P"); f.owner.rename(); await flush();
    f.edit(base.replace("assets/pic.png", "uploads/other.png")); f.owner.save();
    f.edit(base); await f.ack(0, "new/P", returned);
    expect(f.buffer()).toBe(returned); expect(f.sent).toHaveLength(1);
    expect(f.owner.queueState().rebaseConflict).toBe(true);
    f.owner.save(); await flush();
    expect(f.sent[1].args[2]).toContain("uploads/other.png");
    await f.ack(1, "new/P");
    expect(f.sent[2].args[2]).toBe(returned);
    await f.ack(2, "new/P");
    expect(f.current.note.content).toBe(returned);
  });
  it.each([false, true])("holds repeated path segments without guessing an alignment (queued=%s)", async queued => {
    const f = fixture(), base = "![pic](a/a/p.png)\n", mine = "![pic](b/a/p.png)\n";
    f.owner.start(); f.edit(base, "old/a/P"); f.owner.rename(); await flush();
    f.edit(mine); if (queued) f.owner.save();
    await f.ack(0, "old/a/P", "![pic](a/p.png)\n");
    expect(f.sent).toHaveLength(1); expect(f.buffer()).toBe(mine);
    expect(f.owner.queueState().rebaseConflict).toBe(true);
  });
  it.each([false, true])("holds copied references introduced during rename (queued=%s)", async queued => {
    const f = fixture(), base = "![pic](assets/pic.png)\n\nBody\n";
    const mine = base + "![copy](assets/pic.png)\n";
    f.owner.start(); f.edit(base, "new/P"); f.owner.rename(); await flush();
    f.edit(mine); if (queued) f.owner.save();
    await f.ack(0, "new/P", base.replace("assets/", "../old/assets/"));
    expect(f.sent).toHaveLength(1); expect(f.buffer()).toBe(mine);
    expect(f.owner.queueState().rebaseConflict).toBe(true);
  });
  it("does not release conflicting queued work when manual Save has an invalid current name", async () => {
    const f = fixture(), base = "![pic](assets/pic.png)\n";
    f.owner.start(); f.edit(base, "new/P"); f.owner.rename(); await flush();
    f.edit(base.replace("assets/pic.png", "uploads/other.png")); f.owner.save();
    await f.ack(0, "new/P", base.replace("assets/", "../old/assets/"));
    f.edit(f.buffer(), "bad?"); f.owner.save(); await flush();
    expect(f.sent).toHaveLength(1);
    expect(f.owner.queueState().rebaseConflict).toBe(true);
    expect(f.adapters.invalid).toHaveBeenCalled();
  });

  it("has an idle read-only snapshot and safely settles before editing", async () => {
    const { owner } = fixture();
    expect(Object.isFrozen(owner.state())).toBe(true);
    expect(Object.isFrozen(owner.state().queue)).toBe(true);
    expect(owner.queueState()).toBeUndefined();
    expect(owner.state()).toMatchObject({ queue: { status: "idle", unresolved: false }, pendingRenamePrompt: null });
    expect(await owner.settle()).toBe(true);
    expect(owner.discard()).toBe(false);
  });

  it("starts a fresh session with the existing base, and resets aliases only for a resource reset", () => {
    const { owner, current } = fixture();
    owner.start();
    expect(owner.queueState()).toMatchObject({ sessionId: "owner:1", acknowledged: current.note });
    expect(owner.ownsPath("P")).toBe(true);
    owner.end(); expect(owner.queueState()).toBeUndefined();
    expect(owner.ownsPath("P")).toBe(true);
    owner.reset(); expect(owner.ownsPath("P")).toBe(false);
    current.note = { path: "Next" };
    owner.start();
    expect(owner.queueState()).toMatchObject({ sessionId: "owner:2", acknowledged: { path: "Next", content: "" } });
  });

  it("captures each click immediately and keeps literal FIFO content and revisions", async () => {
    const { owner, sent, edit, ack, buffer, adapters } = fixture();
    owner.start(); edit("A"); const a = owner.save();
    edit("B"); const b = owner.save(); edit("D");
    expect(a.submissionId).not.toBe(b.submissionId);
    expect(owner.queueState().active.snapshot).toMatchObject({ content: "A", requestedPath: "P", contentRevision: 1, pathRevision: 0, draftRevision: 1, intent: "save", attachmentPolicy: "none" });
    expect(owner.queueState().active.snapshot).not.toHaveProperty("draftKey");
    expect(Object.isFrozen(owner.queueState().active.snapshot)).toBe(true);
    await flush(); expect(sent.map(item => item.args)).toEqual([["P", "P", "A", "none", "old"]]);
    await ack(0); expect(sent[1].args).toEqual(["P", "P", "B", "none", "A"]);
    await ack(1); expect(buffer()).toBe("D");
    expect(adapters.applyContentAcknowledgement).not.toHaveBeenCalled();
    expect(adapters.drafts.clearAcknowledged).not.toHaveBeenCalled();
  });

  it("ignores equal-content clicks before, during and after saving", async () => {
    const { owner, sent, edit, ack } = fixture();
    expect(owner.save()).toBeNull(); owner.start(); expect(owner.save()).toBeNull();
    edit("same"); owner.save(); expect(owner.save()).toBeNull(); await flush();
    edit("B"); owner.save(); expect(owner.save()).toBeNull();
    await ack(0, "P", "normalized"); expect(sent[1].args[2]).toBe("B");
    await ack(1); expect(owner.save()).toBeNull(); expect(sent).toHaveLength(2);
  });

  it("validates before admission without saving a mode preference", async () => {
    const { owner, edit, sent, adapters } = fixture();
    owner.start(); edit("A"); owner.save(); await flush();
    edit("D", "bad?"); expect(owner.save(true)).toBeNull();
    expect(sent).toHaveLength(1); expect(owner.queueState().queued).toHaveLength(0);
    expect(adapters.invalid).toHaveBeenCalledWith(expect.any(String));
    expect(adapters.saveEditorPreference).not.toHaveBeenCalled();
  });
  it("a paused queue does not capture the same submitted text again", async () => {
    const { owner, edit, sent, adapters } = fixture(); owner.start(); edit("A"); owner.save(); await flush();
    sent[0].reject({ response: { data: { code: "plugin_cancelled" } } }); await flush();
    expect(owner.save()).toBeNull(); expect(owner.queueState().jobs).toHaveLength(1);
    expect(adapters.held).not.toHaveBeenCalled(); expect(sent).toHaveLength(1);
  });

  it("integrates owned normalization, moved files, route and rename facts in their existing order", async () => {
    const { owner, adapters, edit, ack, current, buffer } = fixture();
    owner.start(); edit("literal", "Q"); owner.rename(); await flush();
    const snapshot = owner.queueState().active.snapshot;
    const movedFiles = [{ oldPath: "a.png", newPath: "b.png" }];
    await ack(0, "Canonical", "normalized", { movedFiles });
    expect(current.note).toEqual({ path: "Canonical", content: "normalized", movedFiles });
    expect(current.requestedPath).toBe("Canonical"); expect(buffer()).toBe("normalized");
    expect(adapters.publish).toHaveBeenCalledExactlyOnceWith(TOPICS.NOTE_RENAME, { oldPath: "P", newPath: "Canonical" });
    expect(adapters.setMovedFiles).toHaveBeenCalledExactlyOnceWith(movedFiles);
    expect(adapters.urlSync.canonicalSaveRoute).toHaveBeenCalledExactlyOnceWith(snapshot, "Canonical", expect.any(Function));
    expect(adapters.updateRenamedLinks).toHaveBeenCalledExactlyOnceWith("P", "Canonical", expect.any(Function));
    expect(adapters.applyNote.mock.invocationCallOrder[0]).toBeLessThan(adapters.publishTitle.mock.invocationCallOrder[0]);
    expect(adapters.publish.mock.invocationCallOrder[0]).toBeLessThan(adapters.urlSync.canonicalSaveRoute.mock.invocationCallOrder[0]);
    expect(adapters.urlSync.canonicalSaveRoute.mock.invocationCallOrder[0]).toBeLessThan(adapters.updateRenamedLinks.mock.invocationCallOrder[0]);
    expect(adapters.drafts.clearAcknowledged).toHaveBeenCalledExactlyOnceWith(1);
    expect(owner.ownsPath("P")).toBe(true); expect(owner.ownsPath("Canonical")).toBe(true);
  });

  it("publishes a content-only save and resets moved files when absent", async () => {
    const { owner, edit, ack, adapters } = fixture();
    owner.start(); edit("A"); owner.save(); await flush(); await ack(0);
    expect(adapters.publish).toHaveBeenCalledExactlyOnceWith(TOPICS.NOTE_SAVE, { path: "P" });
    expect(adapters.setMovedFiles).toHaveBeenCalledWith([]);
    expect(adapters.updateRenamedLinks).not.toHaveBeenCalled();
    expect(adapters.applyContentAcknowledgement).not.toHaveBeenCalled();
  });

  it("preserves newer path intent while queued saves inherit acknowledged canonical identity", async () => {
    const { owner, edit, ack, sent, current, buffer } = fixture();
    owner.start(); edit("A", "Q"); owner.rename(); edit("B"); owner.save(); edit("C", "P"); owner.rename();
    // This case isolates path lineage; conflicting content normalization is
    // covered by the explicit rename-rebase cases above.
    await flush(); await ack(0, "Canonical", "A");
    expect(sent[1].args).toEqual(["Canonical", "Canonical", "B", "none", "A"]);
    expect(current.requestedPath).toBe("P"); expect(buffer()).toBe("C");
    await ack(1, "Canonical", "B"); expect(sent[2].args).toEqual(["Canonical", "P", "C", "none", "B"]);
  });

  it("creates once, uses real identity for B and never closes a new-note save", async () => {
    const { owner, current, edit, ack, sent, adapters } = fixture();
    current.isNewNote = true;
    owner.start(); edit("A"); owner.save(); edit("B"); owner.save(); await flush();
    expect(sent[0]).toMatchObject({ kind: "create", args: ["P", "A"] });
    await ack(0, "Created", "A");
    expect(sent[1]).toMatchObject({ kind: "update", args: ["Created", "Created", "B", "none", "A"] });
    expect(adapters.closeNote).not.toHaveBeenCalled();
    await ack(1, "Created", "B"); expect(adapters.closeNote).not.toHaveBeenCalled();
    expect(adapters.publish.mock.calls).toEqual([[TOPICS.NOTE_CREATE, { path: "Created" }], [TOPICS.NOTE_SAVE, { path: "Created" }]]);
  });

  it("binds default create/update/preview adapters without the view importing transports", async () => {
    const { owner, current, edit, ack } = fixture({}, true);
    current.isNewNote = true; owner.start(); edit("A"); owner.save(); await flush();
    expect(createNote).toHaveBeenCalledExactlyOnceWith("P", "A");
    await ack(0, "Created", "A"); edit("B", "folder/Q"); owner.rename(); await flush();
    expect(previewRename).toHaveBeenCalledExactlyOnceWith("Created", "folder/Q");
    expect(updateNote).toHaveBeenCalledExactlyOnceWith("Created", "folder/Q", "B", "none", "A");
  });

  it("waits for canonical routing before rewriting links or sending queued work", async () => {
    const route = deferred();
    const { owner, edit, sent, ack, adapters } = fixture({ urlSync: { canonicalSaveRoute: vi.fn(() => route.promise) } });
    owner.start(); edit("A", "Q"); owner.rename(); edit("B"); owner.save(); await flush();
    await ack(0, "Q", "A");
    expect(sent).toHaveLength(1); expect(adapters.updateRenamedLinks).not.toHaveBeenCalled();
    route.resolve(); await flush();
    expect(adapters.updateRenamedLinks).toHaveBeenCalledWith("P", "Q", expect.any(Function)); expect(sent).toHaveLength(2);
  });

  it("retains committed identity and held B on a canonical route failure without replay", async () => {
    const error = Error("route failed");
    const { owner, edit, sent, ack, adapters } = fixture({ urlSync: { canonicalSaveRoute: vi.fn(async () => { throw error; }) } });
    owner.start(); edit("A", "Q"); owner.rename(); edit("B"); owner.save(); await flush(); await ack(0, "Q", "A");
    expect(owner.queueState()).toMatchObject({ status: "paused", acknowledged: { path: "Q", content: "A" }, failure: { certainty: "known-committed" } });
    expect(sent).toHaveLength(1); expect(adapters.failed).toHaveBeenCalledWith(error);
    expect(adapters.updateRenamedLinks).not.toHaveBeenCalled();
    expect(adapters.drafts.clearAcknowledged).not.toHaveBeenCalled();
  });
  it("does not resubmit acknowledged normalized text after integration fails", async () => {
    const { owner, edit, ack, buffer } = fixture({ urlSync: { canonicalSaveRoute: vi.fn(async () => { throw Error("route failed"); }) } });
    owner.start(); edit("literal"); owner.save(); await flush(); await ack(0, "P", "normalized");
    expect(buffer()).toBe("normalized"); expect(owner.queueState().failure.certainty).toBe("known-committed");
    expect(owner.save()).toBeNull(); expect(owner.queueState().jobs).toHaveLength(1);
  });
});

describe("save owner joined backlink traversal", () => {
  it("passes the original bound vault to the joined traversal", async () => {
    const vault = { target: { id: "vault-a" }, current: () => true };
    const f = fixture({ captureVault: () => vault });
    f.owner.start();
    f.edit("A", "Q");
    f.owner.rename();
    await flush();
    expect(f.sent[0].args).toEqual(["P", "Q", "A", "none", "old", undefined, vault]);
    await f.ack(0, "Q", "A");
    expect(f.adapters.updateRenamedLinks).toHaveBeenCalledExactlyOnceWith("P", "Q", expect.any(Function), vault);
  });

  it.each(["search", "read", "update"])("keeps Save/departure joined while backlink %s is pending", async stage => {
    const held = deferred(), reached = deferred(), lifetime = createSessionContext();
    const responses = { search: [{ path: "ref" }], read: { content: "[[P]]" }, update: {} };
    const adapters = { search: vi.fn(async () => responses.search), read: vi.fn(async () => responses.read),
      update: vi.fn(async () => responses.update), updated: vi.fn(), failed: vi.fn(),
      [stage]: vi.fn(() => { reached.resolve(); return held.promise; }) };
    let f, route = "P";
    const traversal = createNoteRenameLinks({ ...adapters, ownsPath: path => f.owner.ownsPath(path) });
    f = fixture({ capture: lifetime.capture, ...traversal,
      urlSync: { canonicalSaveRoute: vi.fn(async (_snapshot, path) => { route = path; }) } });
    f.owner.start(); f.edit("A", "Q"); f.owner.rename(); await flush();
    f.sent[0].resolve({ path: "Q", content: "A" }); await reached.promise;
    expect([route, f.owner.queueState().active.phase]).toEqual(["Q", "acknowledging"]);
    let departed = false;
    const departure = f.owner.saveForNavigation().then(result => { departed = true; return result; });
    await flush(); expect(departed).toBe(false); expect(f.sent).toHaveLength(1);
    held.resolve(responses[stage]);
    expect(await departure).toBe(true);
    expect(adapters.update.mock.calls).toEqual([["ref", "ref", "[[Q]]", "none", "[[P]]", "refuse"]]);
    expect(adapters.updated.mock.calls).toEqual([[1]]);
    expect([adapters.failed.mock.calls, f.adapters.failed.mock.calls]).toEqual([[], []]);
  });

  it.each(["search", "read", "update"].flatMap(stage => ["session", "edit", "resource", "capability", "dispose"].map(retirement => [stage, retirement])))
    ("held backlink %s cannot continue after %s retirement", async (stage, retirement) => {
      const held = deferred(), reached = deferred(), completed = deferred(), lifetime = createSessionContext();
      const responses = { search: [{ path: "ref" }, { path: "next" }], read: { content: "[[P]]" }, update: {} };
      const adapters = { search: vi.fn(async () => responses.search), read: vi.fn(async () => responses.read),
        update: vi.fn(async () => responses.update), updated: vi.fn(), failed: vi.fn(),
        [stage]: vi.fn(() => { reached.resolve(); return held.promise; }) };
      let f;
      const traversal = createNoteRenameLinks({ ...adapters, ownsPath: path => f.owner.ownsPath(path) });
      f = fixture({ capture: lifetime.capture, updateRenamedLinks: async (...args) => {
        try { await traversal.updateRenamedLinks(...args); } finally { completed.resolve(); }
      } });
      f.owner.start(); f.edit("A", "Q"); f.owner.rename(); await flush();
      f.sent[0].resolve({ path: "Q", content: "A" }); await reached.promise;
      expect(f.owner.queueState().active.phase).toBe("acknowledging");
      if (retirement === "session") lifetime.advanceProjection();
      else if (retirement === "capability") f.current.canEdit = false;
      else if (retirement === "edit") f.owner.end();
      else if (retirement === "resource") f.owner.reset();
      else f.owner.dispose();
      held.resolve(responses[stage]); await completed.promise; await flush();
      expect(f.current.note).toEqual({ path: "Q", content: "A" });
      expect(adapters.read.mock.calls).toEqual(stage === "search" ? [] : [["ref"]]);
      expect(adapters.update.mock.calls).toEqual(stage === "update" ? [["ref", "ref", "[[Q]]", "none", "[[P]]", "refuse"]] : []);
      expect([adapters.updated.mock.calls, adapters.failed.mock.calls, f.adapters.failed.mock.calls]).toEqual([[], [], []]);
      expect(f.sent).toHaveLength(1);
    });

  it("renewed receipt delivery cannot grant backlink writes to the retired sending authority", async () => {
    const renewal = deferred(), lifetime = createSessionContext();
    let live = true;
    const f = fixture({ capture: () => lifetime.capture().bind(() => live), waitForAuthority: () => live ? null : renewal.promise });
    f.owner.start(); f.edit("A", "Q"); f.owner.rename(); await flush();
    live = false; lifetime.advanceProjection(); f.current.canEdit = false;
    f.sent[0].resolve({ path: "Q", content: "A" }); await flush();
    expect(f.owner.queueState().active.phase).toBe("acknowledging");
    expect(f.adapters.applyNote).not.toHaveBeenCalled();
    live = true; f.current.canEdit = true; lifetime.advanceProjection(); renewal.resolve(); await flush();
    expect(f.current.note).toEqual({ path: "Q", content: "A" });
    expect(f.owner.queueState().status).toBe("idle");
    expect(f.adapters.updateRenamedLinks).not.toHaveBeenCalled();
  });

  it("a failed traversal reports its failure without converting the committed rename into a save failure", async () => {
    const error = Error("backlink unavailable"), failed = vi.fn();
    const traversal = createNoteRenameLinks({ ownsPath: () => false, search: async () => { throw error; }, failed });
    const f = fixture(traversal);
    f.owner.start(); f.edit("A", "Q"); f.owner.rename(); await flush(); await f.ack(0, "Q", "A");
    expect(f.owner.queueState()).toMatchObject({ status: "idle", acknowledged: { path: "Q", content: "A" }, failure: null });
    expect(failed).toHaveBeenCalledExactlyOnceWith(error); expect(f.adapters.failed).not.toHaveBeenCalled();
  });
});

describe("save owner attachment preparation", () => {
  it.each(["move", "relink", "none"])("accepts the exact current prompt's %s choice for its original snapshot", async strategy => {
    const refs = [{ url: "image.png", kind: "image" }];
    const { owner, edit, sent, adapters } = fixture({ preview: vi.fn(async () => refs) });
    owner.start(); edit("A", "folder/P"); owner.rename(); edit("B"); owner.save(); await flush();
    const prompt = owner.state().pendingRenamePrompt;
    expect(Object.isFrozen(prompt)).toBe(true); expect(Object.isFrozen(prompt.identity)).toBe(true);
    expect(prompt.refs).toEqual(refs);
    expect(prompt.identity).toMatchObject({ sessionId: "owner:1", jobId: 1 });
    expect(prompt.identity).not.toHaveProperty("queue");
    expect(prompt.identity).not.toHaveProperty("isCurrent");
    expect(adapters.preview).toHaveBeenCalledExactlyOnceWith("P", "folder/P");
    owner.confirmRename(strategy, {}); expect(sent).toHaveLength(0);
    owner.confirmRename(strategy, prompt.identity); await flush();
    expect(owner.state().pendingRenamePrompt).toBeNull();
    expect(sent[0].args).toEqual(["P", "folder/P", "A", strategy, "old"]);
  });

  it.each(["new", "same-folder", "session"])("skips previews for %s saves", async kind => {
    const { owner, current, edit, sent, adapters, ack } = fixture();
    current.isNewNote = kind === "new"; owner.start(); edit("A", kind === "same-folder" ? "Q" : "folder/P");
    const pending = kind === "session" ? owner.saveForNavigation() : owner.save(); await flush();
    expect(adapters.preview).not.toHaveBeenCalled(); expect(owner.state().pendingRenamePrompt).toBeNull();
    expect(sent).toHaveLength(1);
    if (kind === "session") { await ack(0, "folder/P"); expect(await pending).toBe(true); }
  });

  it.each([null, {}, "invalid"])("pauses invalid rename previews (%j) before mutation", async refs => {
    const { owner, edit, sent } = fixture({ preview: vi.fn(async () => refs) });
    owner.start(); edit("A", "folder/P"); owner.rename(); await flush();
    expect(sent).toHaveLength(0); expect(owner.state().pendingRenamePrompt).toBeNull();
    expect(owner.queueState()).toMatchObject({ status: "paused", failure: { certainty: "known-unsent", message: "Invalid rename preview; no write was sent." } });
  });

  it("pauses on preview rejection without sending a mutation", async () => {
    const error = Error("preview failed");
    const { owner, edit, sent, adapters } = fixture({ preview: vi.fn(async () => { throw error; }) });
    owner.start(); edit("A", "folder/P"); owner.rename(); await flush();
    expect(owner.queueState().failure.certainty).toBe("known-unsent");
    expect(adapters.failed).toHaveBeenCalledWith(error); expect(sent).toHaveLength(0);
  });

  it("cancels only the current prompt and retains queued snapshots as held", async () => {
    const { owner, edit, sent, adapters } = fixture({ preview: vi.fn(async () => [{ url: "a" }]) });
    owner.start(); edit("A", "folder/P"); owner.rename(); edit("B"); owner.save(); await flush();
    owner.cancelRename(owner.state().pendingRenamePrompt.identity); await flush();
    expect(owner.queueState()).toMatchObject({ status: "paused", failure: { certainty: "cancelled-unsent" } });
    expect(owner.queueState().queued.map(job => job.snapshot.content)).toEqual(["B"]);
    edit("C"); expect(owner.save().held).toBe(true); expect(adapters.held).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(0); expect(owner.state().pendingRenamePrompt).toBeNull();
  });

  it("revokes an open prompt at the observation deadline and ignores its stale callbacks", async () => {
    const { owner, edit, sent, adapters } = fixture({ preview: vi.fn(async () => [{ url: "a" }]) });
    owner.start(); edit("A", "folder/P"); owner.rename(); await flush();
    const identity = owner.state().pendingRenamePrompt.identity;
    await vi.advanceTimersByTimeAsync(60_000);
    const failure = owner.queueState().failure;
    expect(owner.state().pendingRenamePrompt).toBeNull();
    owner.confirmRename("move", identity); owner.cancelRename(identity); await flush();
    expect(sent).toHaveLength(0); expect(owner.queueState().failure).toEqual(failure);
    expect(adapters.failed).toHaveBeenCalledOnce();
  });

  it.each(["reset", "start", "dispose", "timeout"])("late previews after %s cannot open prompts or send writes", async action => {
    const preview = deferred();
    const { owner, edit, sent } = fixture({ preview: () => preview.promise });
    owner.start(); edit("A", "folder/P"); owner.rename();
    if (action === "timeout") await vi.advanceTimersByTimeAsync(60_000);
    else owner[action]();
    preview.resolve([{ url: "obsolete" }]); await flush();
    expect(owner.state().pendingRenamePrompt).toBeNull(); expect(sent).toHaveLength(0);
  });

  it("old prompt identities cannot resolve or hide a replacement session's prompt", async () => {
    const { owner, edit, sent } = fixture({ preview: vi.fn(async () => [{ url: "a" }]) });
    owner.start(); edit("old", "folder/P"); owner.rename(); await flush();
    const oldIdentity = owner.state().pendingRenamePrompt.identity;
    owner.start(); edit("new", "next/P"); owner.rename(); await flush();
    const currentIdentity = owner.state().pendingRenamePrompt.identity;
    owner.confirmRename("none", oldIdentity); owner.cancelRename(oldIdentity); await flush();
    expect(owner.state().pendingRenamePrompt.identity).toBe(currentIdentity); expect(sent).toHaveLength(0);
    owner.confirmRename("move", currentIdentity); await flush(); expect(sent[0].args).toEqual(["P", "next/P", "new", "move", "old"]);
  });
});

describe("save owner settlement and decisions", () => {
  it.each(["save", "discard", "cancel"])("resolves dirty work through the existing %s decision", async decision => {
    const { owner, edit, adapters, sent, ack, buffer } = fixture({ requestDecision: vi.fn(async () => decision) });
    owner.start(); edit("draft", "Q"); const pending = owner.resolve(); await flush();
    expect(adapters.requestDecision).toHaveBeenCalledOnce();
    if (decision === "save") {
      expect(sent[0].args).toEqual(["P", "P", "draft", "none", "old"]);
      await ack(0, "P"); expect(await pending).toBe(true);
      expect(adapters.saveEditorPreference).not.toHaveBeenCalled();
    } else {
      expect(await pending).toBe(decision === "discard"); expect(sent).toHaveLength(0);
      expect(buffer()).toBe(decision === "discard" ? "old" : "draft");
      expect(adapters.drafts.clear).toHaveBeenCalledTimes(decision === "discard" ? 1 : 0);
    }
  });

  it("resolves clean work without a decision or extra save", async () => {
    const { owner, adapters } = fixture(); owner.start();
    expect(await owner.resolve()).toBe(true); expect(adapters.requestDecision).not.toHaveBeenCalled();
    expect(adapters.saveEditorPreference).not.toHaveBeenCalled();
  });

  it("a failed barrier aborts this attempt; the next known-paused attempt may explicitly discard", async () => {
    const { owner, edit, sent, adapters, buffer } = fixture({ requestDecision: vi.fn(async () => "discard") });
    owner.start(); edit("A"); owner.save(); const attempt = owner.resolve(); await flush();
    sent[0].reject({ response: { data: { code: "plugin_cancelled" } } }); await flush();
    expect(await attempt).toBe(false); expect(adapters.requestDecision).not.toHaveBeenCalled();
    expect(buffer()).toBe("A"); expect(await owner.resolve()).toBe(true);
    expect(buffer()).toBe("old"); expect(adapters.drafts.clear).toHaveBeenCalledOnce();
  });

  it("unknown or in-flight writes block discard and resolution without asking for a decision", async () => {
    const { owner, edit, sent, adapters } = fixture();
    owner.start(); edit("A"); owner.save(); await flush(); expect(owner.discard()).toBe(false);
    sent[0].reject(Error("lost")); await flush();
    expect(await owner.settle()).toBe(false); expect(await owner.resolve()).toBe(false); expect(owner.discard()).toBe(false);
    expect(adapters.requestDecision).not.toHaveBeenCalled(); expect(adapters.drafts.clear).not.toHaveBeenCalled();
  });

  it("discard restores the latest acknowledged base instead of the original loaded note", async () => {
    const { owner, edit, ack, current, buffer, adapters } = fixture();
    owner.start(); edit("saved", "Q"); owner.rename(); await flush(); await ack(0, "Canonical", "normalized");
    edit("newer", "Elsewhere"); expect(owner.discard()).toBe(true);
    expect(current.requestedPath).toBe("Elsewhere"); expect(buffer()).toBe("normalized");
    expect(adapters.restoreContent).toHaveBeenCalledExactlyOnceWith("normalized");
  });

  it("new-note discard restores its unsaved initial note when no acknowledgement exists", () => {
    const { owner, current, edit, buffer } = fixture();
    current.isNewNote = true; current.note = { path: "Untitled" }; owner.start(); edit("draft", "New");
    expect(owner.discard()).toBe(true); expect(current.requestedPath).toBe("New"); expect(buffer()).toBe("");
  });

  it("navigation saves wait for settlement and refuse a clean handoff over newer edits", async () => {
    const { owner, edit, ack } = fixture();
    owner.start(); edit("A"); const pending = owner.saveForNavigation(); await flush(); edit("D"); await ack(0);
    expect(await pending).toBe(false);
  });

  it("invalid or held navigation saves never authorize a handoff", async () => {
    const { owner, edit, sent, adapters } = fixture();
    owner.start(); edit("A", "bad?"); expect(await owner.saveForNavigation()).toBe(false);
    edit("B", "P"); owner.save(); await flush(); sent[0].reject({ response: { data: { code: "plugin_cancelled" } } }); await flush();
    expect(await owner.saveForNavigation()).toBe(false); expect(sent).toHaveLength(1);
    expect(adapters.held).not.toHaveBeenCalled();
  });

  it.each(["settle", "saveForNavigation"])("a replaced owner makes the old %s barrier unsafe", async method => {
    const { owner, edit, sent, adapters } = fixture();
    owner.start(); edit("A");
    if (method === "settle") owner.save();
    const pending = owner[method](); await flush(); owner.start();
    expect(await pending).toBe(false);
    sent[0].resolve({ path: "Obsolete", content: "A" }); await flush();
    expect(adapters.applyNote).not.toHaveBeenCalled(); expect(owner.queueState().sessionId).toBe("owner:2");
  });

  it("explicit save then resolve waits for the final drain and a decision about unsent newer work", async () => {
    const decision = deferred();
    const { owner, edit, ack, adapters } = fixture({ requestDecision: vi.fn(() => decision.promise) });
    owner.start(); edit("A"); owner.save(); const closing = owner.resolve(); edit("B"); owner.save(); edit("D"); await flush();
    await ack(0); expect(adapters.requestDecision).not.toHaveBeenCalled();
    await ack(1); expect(adapters.requestDecision).toHaveBeenCalledOnce(); expect(adapters.closeNote).not.toHaveBeenCalled();
    decision.resolve("cancel"); await flush(); expect(await closing).toBe(false); expect(adapters.closeNote).not.toHaveBeenCalled();
  });

  it("save settlement never closes a session, including after replacement", async () => {
    const { owner, edit, ack, adapters } = fixture();
    owner.start(); edit("A"); owner.save(); await flush(); await ack(0); expect(adapters.closeNote).not.toHaveBeenCalled();
    adapters.closeNote.mockClear(); const decision = deferred(); adapters.requestDecision.mockReturnValueOnce(decision.promise);
    edit("B"); owner.save(); const resolving = owner.resolve(); edit("D"); await flush(); await ack(1);
    expect(adapters.requestDecision).toHaveBeenCalledOnce();
    owner.start(); edit("Replacement work"); decision.resolve("discard"); await flush();
    expect(await resolving).toBe(false); expect(adapters.restoreContent).not.toHaveBeenCalled();
    expect(adapters.closeNote).not.toHaveBeenCalled();
  });

  it.each([false, true])("late matching acknowledgement settles only its own work (newer buffer=%s) without reviving save-close", async newer => {
    const { owner, edit, sent, adapters } = fixture();
    owner.start(); edit("A"); owner.save(); await flush();
    const wait = owner.settle(); await vi.advanceTimersByTimeAsync(60_000); expect(await wait).toBe(false);
    if (newer) edit("D");
    sent[0].resolve({ path: "P", content: "A" }); await flush();
    expect(owner.queueState().status).toBe(newer ? "paused" : "idle");
    expect(adapters.closeNote).not.toHaveBeenCalled(); expect(adapters.requestDecision).not.toHaveBeenCalled();
    expect(adapters.drafts.clearAcknowledged).not.toHaveBeenCalled();
  });
});
