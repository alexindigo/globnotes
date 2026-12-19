import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdentityApi, createNote, noteWriteResult, updateNote } from "../api.js";
import { Note } from "../classes.js";
import { createNoteRenameLinks } from "../noteRenameLinks.js";
import { createNoteSaveQueue } from "../noteSaveQueue.js";

const wire = vi.hoisted(() => ({ respond: vi.fn() }));
vi.mock("axios", async importOriginal => {
  const { default: axios } = await importOriginal();
  return { default: { ...axios, create: options => axios.create({ ...options,
    adapter: async config => ({ data: await wire.respond(config), status: 200, statusText: "OK", headers: {}, config }),
  }) } };
});

const queues = [];
beforeEach(() => { wire.respond.mockReset(); });
afterEach(() => queues.splice(0).forEach(queue => queue.dispose()));

function bindVault(name, current = () => true) {
  const transport = createIdentityApi({ sessionKey: () => "alice-session", tokens: { getStoredToken: () => "alice-token" } });
  return transport.bindVault({ id: `${name}-id`, name, layout: { mode: "named", revision: 1 } }, current);
}
function submission(content) { return { content, requestedPath: "folder/P", pathRevision: 0, contentRevision: 1, intent: "save" }; }

describe("note transport response unions", () => {
  it("preserves the receipt object itself and only constructs Notes for readable acknowledgements", () => {
    const receipt = { committed: true, saveResult: { status: "merged" } };
    expect(noteWriteResult(receipt)).toBe(receipt);
    const data = { path: "P", content: "saved", version: "v1" };
    expect(noteWriteResult(data)).toEqual(new Note(data));
    expect(noteWriteResult(data)).toBeInstanceOf(Note);
  });

  it.each(["vault-post", "vault-patch", "legacy-post", "legacy-patch"])("%s reaches the FIFO known-committed branch without inventing a base", async mode => {
    const creating = mode.endsWith("post"), vault = mode.startsWith("vault") ? bindVault("work") : undefined;
    const response = { committed: true, saveResult: { status: "merged" } };
    wire.respond.mockResolvedValue(response);
    const initial = creating ? null : { path: "folder/P", content: "original" };
    const acknowledge = vi.fn(), drained = vi.fn(), releaseSend = vi.fn();
    const queue = createNoteSaveQueue({ sessionId: mode, initial, acknowledge, drained, releaseSend,
      send: (snapshot, context) => context.sourcePath
        ? updateNote(context.sourcePath, context.targetPath, snapshot.content, "none", context.baseContent, undefined, vault)
        : createNote(context.targetPath, snapshot.content, vault),
    });
    queues.push(queue);
    const first = queue.submit(submission("sent draft"));
    queue.submit(submission("newer draft"));
    expect(await first.completion).toMatchObject({ status: "acknowledged", result: response });
    expect(queue.state()).toMatchObject({ status: "paused", inFlight: false, acknowledged: initial,
      failure: { certainty: "known-committed", phase: "receipt" } });
    expect(queue.baseContent()).toBe(initial?.content);
    expect(queue.state().active.snapshot.content).toBe("sent draft");
    expect(queue.state().queued.map(job => job.snapshot.content)).toEqual(["newer draft"]);
    expect([acknowledge.mock.calls, drained.mock.calls]).toEqual([[], []]);
    expect(releaseSend).toHaveBeenCalledOnce();
    expect(wire.respond).toHaveBeenCalledOnce();
    const request = wire.respond.mock.calls[0][0];
    expect([request.method, request.url, JSON.parse(request.data)]).toEqual(creating
      ? ["post", "notes", { path: "folder/P", content: "sent draft" }]
      : ["patch", "notes/folder%2FP", { newPath: "folder/P", newContent: "sent draft", baseContent: "original" }]);
    if (vault) expect([request.params.vault, request.headers.Authorization]).toEqual(["work", "Bearer alice-token"]);
  });

  it.each([true, false])("normal ACKs advance the FIFO and exact next base (create=%s)", async creating => {
    const vault = bindVault("work"), acknowledge = vi.fn();
    wire.respond.mockImplementation(async config => {
      const body = JSON.parse(config.data);
      return { path: "canonical/P", content: body.content ?? body.newContent, version: "v1" };
    });
    const queue = createNoteSaveQueue({ sessionId: "normal", initial: creating ? null : { path: "folder/P", content: "base" }, acknowledge,
      send: (snapshot, context) => context.sourcePath
        ? updateNote(context.sourcePath, context.targetPath, snapshot.content, "none", context.baseContent, undefined, vault)
        : createNote(context.targetPath, snapshot.content, vault),
    });
    queues.push(queue);
    const first = queue.submit(submission("A")), second = queue.submit(submission("B"));
    expect(await first.completion).toMatchObject({ status: "acknowledged", result: { path: "canonical/P", content: "A" } });
    expect(await second.completion).toMatchObject({ status: "acknowledged", result: { path: "canonical/P", content: "B" } });
    expect(queue.state()).toMatchObject({ status: "idle", acknowledged: { path: "canonical/P", content: "B" } });
    expect(wire.respond).toHaveBeenCalledTimes(2);
    expect(JSON.parse(wire.respond.mock.calls[1][0].data)).toEqual({ newPath: "canonical/P", newContent: "B", baseContent: "A" });
    expect(acknowledge).toHaveBeenCalledTimes(2);
  });
});

it("routes the complete backlink traversal through the bound vault with the exact read base", async () => {
  wire.respond.mockResolvedValueOnce([{ path: "other/ref" }])
    .mockResolvedValueOnce({ path: "other/ref", content: "[[folder/old]]" })
    .mockResolvedValueOnce({ path: "other/ref", content: "[[folder/new]]" });
  const updated = vi.fn(), failed = vi.fn(), vault = bindVault("work");
  const traversal = createNoteRenameLinks({ ownsPath: () => false, updated, failed });
  await traversal.updateRenamedLinks("folder/old", "folder/new", () => true, vault);
  expect(wire.respond.mock.calls.map(([request]) => [request.method, request.url, request.params, request.headers.Authorization])).toEqual([
    ["get", "search", { vault: "work", term: "folder/old", sort: undefined, order: undefined, limit: undefined, nested: true, folder: undefined }, "Bearer alice-token"],
    ["get", "notes/other%2Fref", { vault: "work" }, "Bearer alice-token"],
    ["patch", "notes/other%2Fref", { vault: "work", file_refs: "none" }, "Bearer alice-token"],
  ]);
  expect(JSON.parse(wire.respond.mock.calls[2][0].data)).toEqual({
    newPath: "other/ref", newContent: "[[folder/new]]", baseContent: "[[folder/old]]", onStale: "refuse",
  });
  expect([updated.mock.calls, failed.mock.calls]).toEqual([[[1]], []]);
});
