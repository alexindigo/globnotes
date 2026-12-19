import { afterEach, expect, it } from "vitest";
import { createIdentityNoteDraftStore } from "../noteDrafts.js";

afterEach(() => { localStorage.clear(); sessionStorage.clear(); });

function recoveryFixture() {
  let remembered = true, accountId = "alice";
  const store = () => createIdentityNoteDraftStore({ prefix: "/capture",
    identity: () => ({ principal: { kind: "account" }, accountId, vaultId: "vault" }),
    tokens: { isCurrentTokenStored: () => remembered },
  });
  return { store, remember: value => { remembered = value; }, account: value => { accountId = value; } };
}

it.each(["", "draft\r\n"])("captures qualified content %j and its exact base once", content => {
  const f = recoveryFixture(), drafts = f.store();
  drafts.save("A", "A draft", 1, "A base");
  drafts.save("B", content, 2, "\uFEFFold\r\nbase\r\n");
  const captured = drafts.captureRecovery("B", 3);
  expect(captured).toMatchObject({ path: "B", content, base: "\uFEFFold\r\nbase\r\n" });
  expect(drafts.captureRecovery("Missing", 3)).toBeNull();
  drafts.release();
  captured.clear();
  expect([f.store().load("A", 0), f.store().load("B", 0)]).toEqual(["A draft", null]);
});

it.each([true, false])("captured qualified clear preserves a newer identical replacement (remembered: %s)", remembered => {
  const f = recoveryFixture(), drafts = f.store();
  drafts.save("B", "same bytes", 1, "old base");
  const captured = drafts.captureRecovery("B", 0);
  f.remember(remembered);
  f.store().save("B", "same bytes", 1, "new base");
  captured.clear();
  const newer = f.store().captureRecovery("B", 0);
  expect([captured.content, captured.base, newer.content, newer.base]).toEqual(["same bytes", "old base", "same bytes", "new base"]);
  newer.clear();
  expect(f.store().load("B", 0)).toBeNull();
});

it("preserves an explicitly empty base and retires older history only for the selected path", () => {
  const f = recoveryFixture();
  f.store().save("B", "older", 1, "older base");
  f.remember(false); f.store().save("B", "newer", 1, "");
  const captured = f.store().captureRecovery("B", 0);
  expect([captured.content, captured.base]).toEqual(["newer", ""]);
  captured.clear(); sessionStorage.clear();
  expect(f.store().load("B", 0)).toBeNull();
});

it("a captured clear cannot retire another account's draft or its original owner's bytes", () => {
  const f = recoveryFixture();
  f.store().save("B", "Alice", 1, "Alice base");
  const captured = f.store().captureRecovery("B", 0);
  f.account("bob"); f.store().save("B", "Bob", 1, "Bob base");
  captured.clear();
  expect(f.store().load("B", 0)).toBe("Bob");
  f.account("alice");
  expect(f.store().load("B", 0)).toBe("Alice");
});

it("recovers existing keys and isolates the same note path in two vaults", () => {
  const path = "Shared/Note";
  let vaultId = "vault-a";
  const store = () => createIdentityNoteDraftStore({ prefix: "/old",
    identity: () => ({ principal: { kind: "account" }, accountId: "alice", vaultId }),
    tokens: { isCurrentTokenStored: () => false },
  });
  const existingScope = encodeURIComponent(JSON.stringify(["/old", '[["account","alice"],"vault-a"]']));
  const existingKey = `globnotes:draft:identity:${existingScope}:Shared%2FNote`;
  const existingDraft = JSON.stringify({ value: "", base: "old base A", order: 2 });
  localStorage.setItem(`${existingKey}:history`, JSON.stringify({ latest: 2, retired: -1 }));
  sessionStorage.setItem(existingKey, existingDraft);
  const a = store().captureRecovery(path, 0);
  expect(a).toMatchObject({ path, content: "", base: "old base A" });
  vaultId = "vault-b";
  const b = store();
  expect(b.captureRecovery(path, 0)).toBeNull();
  b.save(path, "draft B", 1, "base B");
  a.clear();
  expect([b.captureRecovery(path, 0)?.content, sessionStorage.getItem(existingKey)]).toEqual(["draft B", existingDraft]);
  b.captureRecovery(path, 0).clear();
  vaultId = "vault-a";
  expect(store().captureRecovery(path, 0)).toMatchObject({ content: "", base: "old base A" });
});

function fixture() {
  let remembered = true;
  const store = (accountId = "alice") => createIdentityNoteDraftStore({ prefix: "/one",
    identity: () => ({ principal: { kind: "account" }, accountId, vaultId: "vault" }),
    tokens: { isCurrentTokenStored: () => remembered },
  });
  const first = store();
  first.save("Note", "A", 8);
  first.release();
  remembered = false;
  store().save("Note", "B", 1);
  return store;
}

it.each(["acknowledge", "discard", "tab closed"])("recovers the newest surviving draft after %s", action => {
  const store = fixture();
  const recovery = store();
  const offered = recovery.load("Note", 0);
  expect(store("bob").load("Note", 0)).toBeNull();
  if (action === "acknowledge") recovery.clearAcknowledged(0);
  if (action === "discard") recovery.clear();
  if (action === "tab closed") sessionStorage.clear();
  expect([offered, store().load("Note", 0)]).toEqual(["B", action === "tab closed" ? "A" : null]);
});

it("an acknowledgement for A cannot erase a newer copy B with identical text", () => {
  const store = fixture();
  sessionStorage.clear();
  const recovery = store();
  expect(recovery.load("Note", 0)).toBe("A");
  store().save("Note", "A", 1);
  recovery.clearAcknowledged(0);
  const surviving = store().load("Note", 0);
  sessionStorage.clear();
  expect([surviving, store().load("Note", 0)]).toEqual(["A", null]);
});

it("a rejected replacement leaves the prior draft text and base together", () => {
  const quota = new DOMException("Storage is full", "QuotaExceededError");
  let budget = Infinity;
  const local = {
    getItem: key => localStorage.getItem(key),
    removeItem: key => localStorage.removeItem(key),
    setItem(key, value) {
      if (budget-- <= 0) throw quota;
      localStorage.setItem(key, value);
    },
  };
  const store = () => createIdentityNoteDraftStore({ prefix: "/one", local,
    identity: () => ({ principal: { kind: "account" }, accountId: "alice", vaultId: "vault" }),
    tokens: { isCurrentTokenStored: () => true },
  });
  store().save("Note", "first", 1, "first base");
  // Two writes fit but the third does not; either replacement result must be
  // a complete generation even if its order reservation already succeeded.
  budget = 2;
  let rejected = false;
  try { store().save("Note", "second", 2, "second base"); }
  catch (error) { expect(error).toBe(quota); rejected = true; }
  const recovery = store();
  expect([recovery.load("Note", 0), recovery.base("Note")]).toEqual(rejected
    ? ["first", "first base"] : ["second", "second base"]);
  budget = 1;
  expect(() => store().save("Note", "third", 3, "third base")).toThrow(quota);
  expect([recovery.load("Note", 0), recovery.base("Note")]).toEqual(rejected
    ? ["first", "first base"] : ["second", "second base"]);
});
