// @vitest-environment jsdom
import { expect, it } from "vitest";
import { createWebHistory } from "vue-router";
import { createClientRouter } from "../router.js";
import { createVaultState } from "../vaultState.js";
import { decideNavigation, noteResourceIdentity } from "../noteNavigationGate.js";
import { createNoteUrlSync } from "../noteUrlSync.js";
import { registerSessionParticipant } from "../sessionActions.js";
import { boundedMilestone } from "./helpers/bounded-milestone.js";
import { clearLastVault, readLastVault } from "../vaultPreferenceScope.js";

async function fixture(holdRestore) {
  const events = [];
  const capabilities = { canRead: true, canEdit: true, canManageVault: false };
  let live = null;
  const vaults = createVaultState({ captureCredential: () => () => true, liveProjection: () => live,
    acceptProjection: projection => { live = projection; }, io: {
    getVaults: () => ({ layout: { mode: "named", revision: 2 }, canCreateVault: false,
      vaults: ["a", "b"].map(name => ({ id: name.toUpperCase(), name, status: "active", capabilities })) }),
    bindVault: target => ({ getConfig: () => ({ vaultId: target.id, capabilities }) }),
  } });
  window.history.replaceState(null, "", "/a/Same");
  const history = createWebHistory();
  const go = history.go.bind(history);
  history.go = (delta, ...options) => {
    if (holdRestore && delta === 1) {
      holdRestore.resolve(() => go(delta, ...options));
      holdRestore = null;
    } else go(delta, ...options);
  };
  const router = createClientRouter({ history, vaults: () => vaults, setTitle() {},
    publishFact: (topic, data) => events.push([topic, data]),
    routeTable: [{ path: "/:path(.*)", name: "note", component: { render() {} } }],
  });
  await router.push("/a/Same");
  await router.push("/b/Same");
  return { vaults, router, events, async close() { router.options.history.destroy(); await vaults.dispose(); } };
}

function nextRoute(router, predicate) {
  const { promise, resolve } = Promise.withResolvers();
  const stop = router.afterEach((to, from, failure) => {
    if (predicate(to, from, failure)) { stop(); resolve(failure); }
  });
  return promise;
}

it("keeps a dirty named-vault editor on fragment-only navigation through departure preflight", async () => {
  const { vaults, router, close } = await fixture();
  const decisions = [];
  const editor = { vaultId: "B", resourceIdentity: noteResourceIdentity("Same", {}),
    editMode: true, editorMode: "markdown", dirty: true, queue: { status: "idle", canDiscard: true } };
  const unregister = registerSessionParticipant("note", {
    needsRouteSettlement(to) {
      const action = decideNavigation(editor, to);
      decisions.push(action);
      return action.type !== "sync-editor";
    },
    hasUnsavedChanges: () => true,
    requestDecision: () => "cancel",
  });
  try {
    expect(await router.replace("/b/Same#source:L1")).toBeUndefined();
    expect([router.currentRoute.value.fullPath, vaults.snapshot().selected.id, decisions]).toEqual([
      "/b/Same#source:L1", "B", [{ type: "sync-editor", mode: "markdown", line: { from: 1, to: 1 } }],
    ]);
  } finally { unregister(); await close(); }
});

it("cancels Back with the draft and outgoing target retained, then accepts Back and Forward", async () => {
  const { vaults, router, events, close } = await fixture();
  const asked = Promise.withResolvers(), decision = Promise.withResolvers();
  const draft = { value: "B's unsaved text" };
  const unregister = registerSessionParticipant("note", {
    hasUnsavedChanges: () => !!draft.value,
    requestDecision() { asked.resolve(); return decision.promise; },
    discard: () => { draft.value = ""; },
  });
  try {
    router.back(); await asked.promise;
      expect([router.currentRoute.value.fullPath, vaults.snapshot().selected.id, draft.value, events]).toEqual([
        "/b/Same", "B", "B's unsaved text", [["note:open", { path: "Same", vaultId: "A" }], ["note:open", { path: "Same", vaultId: "B" }]],
      ]);
    decision.resolve("cancel");
    await vaults.settle();
    expect([window.location.pathname, vaults.snapshot().selected.id, draft.value]).toEqual(["/b/Same", "B", "B's unsaved text"]);
    unregister();
    const back = nextRoute(router, () => true); router.back(); expect(await back).toBeUndefined();
    const forward = nextRoute(router, () => true); router.forward(); expect(await forward).toBeUndefined();
    expect(events.slice(2)).toEqual([["note:open", { path: "Same", vaultId: "A" }], ["note:open", { path: "Same", vaultId: "B" }]]);
  } finally { unregister(); await close(); }
});

it("waits for a rename acknowledgement during Back without overwriting the destination history entry", async () => {
  const { vaults, router, events, close } = await fixture();
  const admitted = Promise.withResolvers(), release = Promise.withResolvers();
  let dirty = true;
  const url = createNoteUrlSync({ router, ownerId: "editor", getPath: () => "Same", getState: () => ({ editMode: false }),
    getVaultId: () => vaults.snapshot().selected.id, getSessionId: () => "edit-B", resourceUrl: path => `/b/${path}` });
  const unregister = registerSessionParticipant("note", {
    hasUnsavedChanges: () => dirty,
    requestDecision: () => "save",
    async save() {
      admitted.resolve(); await release.promise;
      const committed = await url.canonicalSaveRoute({ vaultId: "B", sessionId: "edit-B", submissionId: 1 }, "Renamed");
      dirty = false;
      return committed;
    },
  });
  try {
    const settled = nextRoute(router, to => to.fullPath === "/a/Same");
    router.back(); await admitted.promise;
    expect([window.location.pathname, router.currentRoute.value.fullPath, vaults.snapshot().selected.id]).toEqual(["/b/Same", "/b/Same", "B"]);
    release.resolve();
    const failure = await settled;
    expect({ failed: !!failure, url: window.location.pathname, active: vaults.snapshot().selected.id,
      committedNotes: events.slice(2) }).toEqual({ failed: false, url: "/a/Same", active: "A",
      committedNotes: [["note:open", { path: "Renamed", vaultId: "B" }], ["note:open", { path: "Same", vaultId: "A" }]] });
    const forward = nextRoute(router, to => to.path === "/b/Renamed");
    router.forward(); expect(await forward).toBeUndefined();
    expect([window.location.pathname, window.location.hash, vaults.snapshot().selected.id]).toEqual(["/b/Renamed", "#view", "B"]);
  } finally { unregister(); url.dispose(); await close(); }
});

it("publishes a rename acknowledged before Back restores the origin, then replays Back", async () => {
  const restoring = Promise.withResolvers();
  const { vaults, router, events, close } = await fixture(restoring);
  const url = createNoteUrlSync({ router, ownerId: "editor", getPath: () => "Same", getState: () => ({ editMode: false }),
    getVaultId: () => vaults.snapshot().selected.id, getSessionId: () => "edit-B", resourceUrl: path => `/b/${path}` });
  try {
    const back = nextRoute(router, to => to.fullPath === "/a/Same");
    router.back();
    const restore = await boundedMilestone(restoring.promise, "Back requested physical restoration");
    expect([window.location.pathname, router.currentRoute.value.fullPath, vaults.snapshot().selected.id]).toEqual(["/a/Same", "/b/Same", "B"]);
    const receipt = url.canonicalSaveRoute({ vaultId: "B", sessionId: "edit-B", submissionId: 1 }, "Renamed")
      .then(applied => ({ applied }), error => ({ error: error.message }));
    expect([window.location.pathname, router.currentRoute.value.fullPath, events.length]).toEqual(["/a/Same", "/b/Same", 2]);

    restore();
    expect(await boundedMilestone(receipt, "canonical rename acknowledgement")).toEqual({ applied: true });
    expect(await boundedMilestone(back, "replayed Back")).toBeUndefined();
    expect([window.location.pathname, vaults.snapshot().selected.id, events.slice(2)]).toEqual([
      "/a/Same", "A", [["note:open", { path: "Renamed", vaultId: "B" }], ["note:open", { path: "Same", vaultId: "A" }]],
    ]);
    const forward = nextRoute(router, to => to.path === "/b/Renamed");
    router.forward();
    expect(await boundedMilestone(forward, "Forward to renamed note")).toBeUndefined();
    expect([window.location.pathname, window.location.hash, vaults.snapshot().selected.id]).toEqual(["/b/Renamed", "#view", "B"]);
  } finally { url.dispose(); await close(); }
});

it("does not dispatch to another vault when the existing settings participant cannot settle an unknown write", async () => {
  const { vaults, router, events, close } = await fixture();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const unregister = registerSessionParticipant("settings", {
    settlePending() { entered.resolve(); return release.promise; },
    hasUnsavedChanges: () => true,
    requestDecision: () => { throw new Error("An unknown write is not a discard decision."); },
  });
  try {
    const result = router.push("/a/Same");
    await boundedMilestone(entered.promise, "settings still owns its write");
    expect([location.pathname, vaults.snapshot().selected.id, events.length]).toEqual(["/b/Same", "B", 2]);
    release.resolve(false);
    expect(await result).toMatchObject({ departureCancelled: true });
    expect([location.pathname, vaults.snapshot().selected.id, events.length]).toEqual(["/b/Same", "B", 2]);
  } finally { unregister(); await close(); }
});

it("cancels a dirty switch to another vault without replacing the committed last vault", async () => {
  const { router, vaults, close } = await fixture();
  const decisions = [];
  const unregister = registerSessionParticipant("note", {
    hasUnsavedChanges: () => true,
    requestDecision() { decisions.push("cancel"); return "cancel"; },
  });
  try {
    const result = await router.push("/a/");
    expect(result).toMatchObject({ departureCancelled: true });
    expect([decisions, router.currentRoute.value.fullPath, vaults.snapshot().selected.id, readLastVault("", null)])
      .toEqual([["cancel"], "/b/Same", "B", "B"]);
  } finally {
    unregister();
    clearLastVault("", null);
    await close();
  }
});
