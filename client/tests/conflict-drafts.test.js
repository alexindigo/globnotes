import { describe, expect, it } from "vitest";
import { createConflictDraftStore, createIdentityConflictDraftStore } from "../conflictDrafts.js";
import { accountProjection } from "./helpers/account-projection.js";
const storage = () => { const map = new Map(); return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key), map }; };
const record = content => ({ content, revision: 3, base: { original: { kind: "version", version: "o" }, copy: { kind: "version", version: "c" } } });
describe("conflict browser drafts", () => {
  it("isolates merge drafts with the same conflict identity in two vaults", () => {
    const local = storage(), session = storage(), id = "Shared/Note";
    let identity = { ...accountProjection(), vaultId: "vault-a" };
    const make = () => createIdentityConflictDraftStore({ local, session, prefix: "/one", identity: () => identity,
      tokens: { isCurrentTokenStored: () => true } });
    const a = make();
    a.save("scope", id, record("merge A"), 1);
    identity = { ...identity, vaultId: "vault-b" };
    const b = make();
    expect(b.load("scope", id)).toBeNull();
    b.save("scope", id, record("merge B"), 1);
    expect(a.clear()).toBe("skipped");
    a.clearAcknowledged(1);
    expect([b.load("scope", id), local.map.size]).toEqual([record("merge B"), 2]);
    expect(b.clear()).toBe("cleared");
    identity = { ...identity, vaultId: "vault-a" };
    expect([make().load("scope", id), local.map.size]).toEqual([record("merge A"), 1]);
  });

  it.each([true, false])("isolates A/B/A custody with remembered=%s and never adopts legacy bytes", remembered => {
    const local = storage(), session = storage();
    let identity = accountProjection();
    const options = { local, session, tokens: { isCurrentTokenStored: () => remembered }, identity: () => identity, prefix: "/one" };
    const make = (overrides = {}) => createIdentityConflictDraftStore({ ...options, ...overrides });
    const legacy = createConflictDraftStore({ local, session, isTokenStored: () => remembered });
    legacy.save("scope", "a", record("unowned"), 1);
    const a = make(); expect(a.load("scope", "a")).toBeNull();
    a.save("scope", "a", record("\uFEFFalice\r\n"), 1);
    expect(make({ prefix: "/other" }).load("scope", "a")).toBeNull();
    identity = { ...identity, vaultId: "other" }; expect(make().load("scope", "a")).toBeNull();
    identity = accountProjection({ login: "bob" }); const b = make();
    expect(b.load("scope", "a")).toBeNull(); b.clear();
    expect(a.load("scope", "a")).toBeNull(); a.save("scope", "a", record("wrong owner"), 2); a.clear(); a.clearAcknowledged(2);
    b.save("scope", "a", record("bob"), 1); a.release();
    identity = accountProjection({ generation: "renewed" });
    b.clear(); b.clearAcknowledged(1);
    const renewed = make(); expect(renewed.load("scope", "a")).toEqual(record("\uFEFFalice\r\n"));
    renewed.clear(); expect(make().load("scope", "a")).toBeNull();
    identity = accountProjection({ login: "bob" }); expect(make().load("scope", "a")).toEqual(record("bob"));
    expect(legacy.load("scope", "a")).toEqual(record("unowned"));
    expect((remembered ? session : local).map.size).toBe(0);
    expect([...(remembered ? local : session).map.keys()].some(key => key.startsWith("globnotes:conflict-draft:identity:v1:"))).toBe(true);
  });
  it("qualified custody preserves revision and exact-byte replacement claims", () => {
    const local = storage(), session = storage();
    const make = () => createIdentityConflictDraftStore({ local, session, prefix: "", identity: accountProjection,
      tokens: { isCurrentTokenStored: () => true } });
    const first = make(), next = make();
    first.save("scope", "a", record("old"), 1); first.save("scope", "b", record("new"), 2);
    first.clearAcknowledged(1); expect(next.load("scope", "a")).toBeNull();
    next.save("scope", "b", record("replacement"), 3); first.clear();
    expect(make().load("scope", "b")).toEqual(record("replacement"));
    next.release(); next.clear(); expect(make().load("scope", "b")).toEqual(record("replacement"));
  });
  it("separates deployment/vault/id, preserves exact text and remembered-token storage", () => {
    const local = storage(), session = storage(); let remembered = true;
    const drafts = createConflictDraftStore({ local, session, isTokenStored: () => remembered });
    drafts.save("/prefix:globnotes", "a", record("\uFEFF# literal\r\n"), 1);
    remembered = false; drafts.save("/prefix:globnotes", "b", record("session"), 2);
    expect(drafts.load("/other:globnotes", "a")).toBeNull(); expect(drafts.load("/prefix:other", "a")).toBeNull();
    expect(drafts.load("/prefix:globnotes", "a")).toEqual(record("\uFEFF# literal\r\n"));
    expect(local.map.size).toBe(1); expect(session.map.size).toBe(1);
    expect([...local.map.keys()][0]).toMatch(/^globnotes:conflict-draft:/);
  });
  it("acknowledges only captured revisions and never clears a replacement owner's value", () => {
    const local = storage(), session = storage(), options = { local, session, isTokenStored: () => true };
    const a = createConflictDraftStore(options), b = createConflictDraftStore(options);
    a.save("scope", "a", record("old"), 1); a.save("scope", "b", record("new"), 2);
    a.clearAcknowledged(1); expect(a.load("scope", "a")).toBeNull(); expect(a.load("scope", "b").content).toBe("new");
    b.save("scope", "b", record("replacement"), 3); a.clear(); expect(b.load("scope", "b").content).toBe("replacement");
    b.release(); b.clear(); expect(b.load("scope", "b").content).toBe("replacement");
  });
});
