// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { createNoteUrlSync } from "../noteUrlSync.js";

it("does not canonicalize an old receipt onto a same-path note in another vault or edit session", async () => {
  let target = "A", editSession = "editing-1";
  const router = { currentRoute: { value: { fullPath: "/b/Same" } }, replace: vi.fn(path => {
    router.currentRoute.value = { fullPath: path };
  }) };
  const owner = createNoteUrlSync({ router, ownerId: "note-owner", getPath: () => "Same",
    getState: () => ({ editMode: true, editorMode: "wysiwyg" }), getVaultId: () => target,
    getSessionId: () => editSession, resourceUrl: path => `/${target.toLowerCase()}/${path}` });
  const original = Object.freeze({ vaultId: "A", sessionId: "editing-1", submissionId: 1 });
  const wire = Promise.withResolvers();
  const delivered = wire.promise.then(result => owner.canonicalSaveRoute(original, result.path));
  target = "B";
  wire.resolve({ path: "Renamed" });
  expect(await delivered).toBe(false);
  expect(router.currentRoute.value.fullPath).toBe("/b/Same");
  target = "A"; editSession = "editing-2";
  expect(await owner.canonicalSaveRoute(original, "Renamed")).toBe(false);
  expect(router.replace.mock.calls).toEqual([]);
  expect(await owner.canonicalSaveRoute({ ...original, sessionId: "editing-2" }, "Renamed")).toBe(true);
  expect(router.replace.mock.calls).toEqual([["/a/Renamed#edit"]]);
  owner.dispose();
});
