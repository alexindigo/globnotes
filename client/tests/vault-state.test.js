// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createVaultState } from "../vaultState.js";
import { boundedMilestone } from "./helpers/bounded-milestone.js";

const member = (id, name = id) => ({ id, name, status: "active", capabilities: { canRead: true, canEdit: true, canManageVault: false } });
const listing = (vaults, mode, revision) => ({ vaults, layout: { mode, revision }, canCreateVault: true });

describe("vault selection", () => {
  it.each(["earlier", "later"])("both same-credential callers succeed when the %s read finishes first", async first => {
    const old = Promise.withResolvers(), latest = Promise.withResolvers();
    const oldEntered = Promise.withResolvers(), latestEntered = Promise.withResolvers();
    const a = member("A", "globnotes"), b = member("B", "family");
    const root = listing([a], "root", 1), named = listing([a, b], "named", 2);
    const getVaults = vi.fn()
      .mockImplementationOnce(() => { oldEntered.resolve(); return old.promise; })
      .mockImplementationOnce(() => { latestEntered.resolve(); return latest.promise; });
    const owner = createVaultState({ io: { getVaults }, captureCredential: () => () => true });
    try {
      const firstRead = owner.refresh();
      await boundedMilestone(oldEntered.promise, "first registry read entered");
      const secondRead = owner.refresh();
      await boundedMilestone(latestEntered.promise, "second registry read entered");
      if (first === "earlier") old.resolve(root);
      latest.resolve(named);
      expect(await secondRead).toBe(true);
      old.resolve(root);
      expect(await firstRead).toBe(true);
      expect(owner.snapshot()).toEqual({ ...named, selected: null });
    } finally { old.resolve(root); latest.resolve(named); await owner.dispose(); }
  });

  it("reports a failed replacement to the earlier caller without installing its obsolete list", async () => {
    const old = Promise.withResolvers(), entered = Promise.withResolvers();
    const root = listing([member("A", "globnotes")], "root", 1);
    const failure = new Error("registry unavailable");
    const getVaults = vi.fn()
      .mockImplementationOnce(() => { entered.resolve(); return old.promise; })
      .mockRejectedValueOnce(failure);
    const owner = createVaultState({ io: { getVaults }, captureCredential: () => () => true });
    try {
      const firstRead = owner.refresh();
      await boundedMilestone(entered.promise, "first registry read entered");
      const secondRead = owner.refresh();
      old.resolve(root);
      await expect(secondRead).rejects.toBe(failure);
      expect(await firstRead).toBe(false);
      expect(owner.snapshot()).toEqual({ layout: null, vaults: [], selected: null, canCreateVault: false });
    } finally { old.resolve(root); await owner.dispose(); }
  });

  it("returns false to an aborted caller while the same credential's other read succeeds", async () => {
    const old = Promise.withResolvers(), entered = Promise.withResolvers();
    const root = listing([member("A", "globnotes")], "root", 1);
    const named = listing([member("A", "globnotes"), member("B", "family")], "named", 2);
    const getVaults = vi.fn()
      .mockImplementationOnce(() => { entered.resolve(); return old.promise; })
      .mockResolvedValueOnce(named);
    const owner = createVaultState({ io: { getVaults }, captureCredential: () => () => true });
    const abort = new AbortController();
    try {
      const firstRead = owner.refresh({ signal: abort.signal });
      await boundedMilestone(entered.promise, "abortable registry read entered");
      const secondRead = owner.refresh();
      old.resolve(root);
      abort.abort();
      expect(await Promise.all([firstRead, secondRead])).toEqual([false, true]);
      expect(owner.snapshot()).toEqual({ ...named, selected: null });
    } finally { old.resolve(root); await owner.dispose(); }
  });

  it("rejects obsolete lists and never picks a remembered or hidden name", async () => {
    let generation = 0;
    const stale = Promise.withResolvers(), entered = Promise.withResolvers();
    const read = vi.fn().mockImplementationOnce(() => { entered.resolve(); return stale.promise; })
      .mockResolvedValue(listing([member("B", "b")], "named", 2));
    const owner = createVaultState({ io: { getVaults: read }, captureCredential() {
      const captured = generation; return () => captured === generation;
    } });
    const old = owner.refresh(); await entered.promise;
    generation++;
    expect(owner.snapshot()).toEqual({ layout: null, vaults: [], selected: null, canCreateVault: false });
    expect(await owner.refresh()).toBe(true);
    stale.resolve(listing([member("A", "a")], "named", 1));
    expect(await old).toBe(false);
    expect(owner.snapshot()).toEqual({ ...listing([member("B", "b")], "named", 2), selected: null });
    expect(await owner.prepare("/a/Same")).toBeNull();
    await owner.dispose();
  });

  it("changes layout without reinterpreting the accepted path or expiring its vault scope", async () => {
    const a = member("A", "globnotes"), b = member("B", "family");
    const bindVault = vi.fn(target => ({ getConfig: () => ({ vaultId: target.id, capabilities: { canRead: true } }) }));
    const read = vi.fn().mockResolvedValueOnce(listing([a], "root", 1)).mockResolvedValueOnce(listing([a, b], "named", 2));
    const owner = createVaultState({ prefix: "/p", io: { getVaults: read, bindVault }, captureCredential: () => () => true });
    const route = await owner.prepare("/p/family/Same?x=1&x=2#source:L2");
    expect(owner.snapshot().selected).toBeNull();
    expect(route.commit()).toBe(true);
    const aBefore = owner.transportScope();
    expect(await owner.refresh()).toBe(true);
    expect([aBefore.current(), owner.canonical(), owner.locate("/p/family/Same").target.id]).toEqual([
      true, "/p/globnotes/family/Same?x=1&x=2#source:L2", "B",
    ]);
    expect((await owner.prepare(owner.canonical())).commit()).toBe(true);
    expect([aBefore.current(), owner.snapshot().selected]).toEqual([true, { id: "A", name: "globnotes", layout: { mode: "named", revision: 2 } }]);
    await owner.dispose();
    expect(aBefore.current()).toBe(false);
  });

  it("keeps the original vault transport through same-account reauthentication and retires it on departure", async () => {
    let generation = 0, accountId = "alice";
    const canRead = { canRead: true };
    const owner = createVaultState({
      io: {
        getVaults: () => listing([member("A", "first"), member("B", "second")], "named", 1),
        bindVault: target => ({
          getConfig: () => ({ principal: { kind: "account" }, accountId, vaultId: target.id, capabilities: canRead }),
        }),
      },
      captureCredential() {
        const captured = generation;
        return () => captured === generation;
      },
    });
    const commit = async path => {
      expect((await owner.prepare(path, { departureSettled: true })).commit()).toBe(true);
    };
    await commit("/first/Note");
    const original = owner.transportScope(), live = owner.currentScope();
    generation++;
    expect(live.current()).toBe(false);
    await commit("/first/Note#source:L2");
    expect(original.current()).toBe(true);
    expect(live.current()).toBe(false);

    accountId = "bob";
    generation++;
    await commit("/first/Note");
    expect(original.current()).toBe(false);
    const replacement = owner.transportScope();
    await commit("/second/Note");
    await commit("/first/Note");
    expect(replacement.current()).toBe(false);
    await owner.dispose();
  });
});
