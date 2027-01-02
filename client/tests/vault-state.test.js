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

  describe("an address of the page that is open", () => {
    async function opened({ open = true } = {}) {
      const capabilities = { canRead: true }, credential = { generation: 0 }, asked = [];
      const live = { value: null };
      const owner = createVaultState({ liveProjection: () => live.value, acceptProjection: value => { live.value = value; },
        io: {
          getVaults: () => listing([member("A", "first"), member("B", "second")], "named", 1),
          bindVault: target => ({ getConfig() { asked.push(target.id); return { principal: { kind: "account" }, accountId: "alice", vaultId: target.id, capabilities }; } }),
        },
        captureCredential() { const captured = credential.generation; return () => captured === credential.generation; },
      });
      if (open) expect((await owner.prepare("/first/Note")).commit()).toBe(true); else await owner.refresh();
      asked.length = 0;
      return { owner, live, credential, asked };
    }

    it("is admitted from the live session, without a request", async () => {
      const { owner, live, asked } = await opened(), scope = owner.transportScope();
      const admitted = owner.admitAddress("/first/Note#source:L2");
      expect([admitted.route.hash, admitted.target.id, admitted.projection === live.value, admitted.current()]).toEqual(["#source:L2", "A", true, true]);
      expect([admitted.commit(), admitted.commit(), owner.canonical(), scope.current(), asked]).toEqual([true, false, "/first/Note#source:L2", true, []]);
      await owner.dispose();
    });

    it.each([
      ["before any page is open", { open: false }, () => {}],
      ["without a live session", {}, f => { f.live.value = null; }],
      ["for a session of another vault", {}, f => { f.live.value = { ...f.live.value, vaultId: "B" }; }],
      ["for a session of no vault", {}, f => { f.live.value = { ...f.live.value, vaultId: null }; }],
      ["without read access", {}, f => { f.live.value = { ...f.live.value, capabilities: { canRead: false } }; }],
      ["until a required password change is made", {}, f => { f.live.value = { ...f.live.value, principal: { kind: "account", passwordChangeRequired: true } }; }],
      ["under a sign-in whose vault list is not read yet", {}, f => { f.credential.generation++; }],
    ])("is refused %s", async (_label, options, change) => {
      const f = await opened(options);
      change(f);
      expect([f.owner.admitAddress("/first/Note#edit"), f.asked]).toEqual([null, []]);
      await f.owner.dispose();
    });

    it("is refused if the same address means another note since the layout changed", async () => {
      let live = null;
      const a = member("A", "globnotes"), layouts = [listing([a], "root", 1), listing([a, member("B", "second")], "named", 2)];
      const getConfig = vi.fn(() => ({ vaultId: "A", capabilities: { canRead: true } }));
      const owner = createVaultState({ captureCredential: () => () => true, liveProjection: () => live, acceptProjection: value => { live = value; },
        io: { getVaults: () => layouts.shift(), bindVault: () => ({ getConfig }) } });
      // In the root layout this is the note "globnotes/Note", in the named one "Note".
      expect((await owner.prepare("/globnotes/Note")).commit()).toBe(true);
      const admitted = owner.admitAddress("/globnotes/Note#edit");
      expect(admitted.current()).toBe(true);
      await owner.refresh();
      expect([admitted.commit(), owner.admitAddress("/globnotes/Note#edit"), getConfig.mock.calls.length]).toEqual([false, null, 1]);
      await owner.dispose();
    });

    it("of a saved note is admitted for that note's path only", async () => {
      const f = await opened();
      expect(f.owner.admitAddress("/first/Renamed", "Other")).toBeNull();
      expect([f.owner.admitAddress("/first/Renamed", "Renamed").commit(), f.owner.canonical(), f.asked]).toEqual([true, "/first/Renamed", []]);
      await f.owner.dispose();
    });

    it.each(["/second/Note#edit", "/third/Note#edit", "/_/login", "/first/Other#edit"])("is refused for anything but the open page: %s", async address => {
      const f = await opened();
      expect([f.owner.admitAddress(address), f.asked]).toEqual([null, []]);
      await f.owner.dispose();
    });

    it.each([
      ["the session ended", f => { f.live.value = null; }],
      ["another sign-in replaced it", f => { f.credential.generation++; }],
      ["a password change became required", f => { f.live.value = { ...f.live.value, principal: { kind: "account", passwordChangeRequired: true } }; }],
      ["a newer address was admitted", f => f.owner.admitAddress("/first/Note#view")],
    ])("is not committed once %s", async (_label, change) => {
      const f = await opened(), admitted = f.owner.admitAddress("/first/Note#edit");
      change(f);
      expect([admitted.current(), admitted.commit(), f.owner.canonical()]).toEqual([false, false, f.credential.generation ? null : "/first/Note"]);
      await f.owner.dispose();
    });

    it("renews the scope of the same account after it signed in again", async () => {
      const f = await opened(), original = f.owner.transportScope(), expired = f.owner.currentScope();
      f.credential.generation++;
      await f.owner.refresh();
      expect([expired.current(), f.owner.admitAddress("/first/Note#edit").commit()]).toEqual([false, true]);
      expect([f.owner.currentScope().current(), original.current(), f.asked]).toEqual([true, true, []]);
      await f.owner.dispose();
    });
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
