// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { createMemoryHistory } from "vue-router";
import { createIdentityApi } from "../api.js";
import { appRelativePath } from "../notePath.js";
import { createClientRouter } from "../router.js";
import { registerSessionParticipant } from "../sessionActions.js";
import { createVaultCreationState } from "../vaultCreationState.js";
import { createVaultState } from "../vaultState.js";
import { boundedMilestone } from "./helpers/bounded-milestone.js";

const prefix = "/p";
const firstId = "00000000-0000-4000-8000-000000000001";
const secondId = "00000000-0000-4000-8000-000000000002";
const capabilities = { canRead: true, canEdit: true, canManageVault: true };
const entry = (id, name, status = "active") => ({ id, name, status, capabilities });
const create = (name, everybodyElse = "none", operationId = firstId) => ({ action: "create", operationId, name, everybodyElse });
const status = { action: "status", operationId: firstId };
const adoption = (confirmation, name = "family") => ({ operationId: firstId, status: "adoption_required", name, confirmation });
const refused = (status, data) => ({ response: { status, data } });
const missing = () => refused(404, { detail: "Vault creation operation not found." });
const registered = { operationId: firstId, status: "available", vaultId: "new", layoutRevision: 2, canonicalUrl: "/p/family/",
  effects: { directory: true, acl: true, registered: true, available: true } };
const pending = { operationId: firstId, status: "pending", layoutRevision: 1,
  effects: { directory: true, acl: false, registered: false, available: false } };

async function fixture({ old = false, allowed = true, ...overrides } = {}) {
  const events = [];
  let generation = 1, calls = 0;
  const projection = { layout: { mode: old ? "root" : "named", revision: 1 }, vaults: old ? [entry("old", "globnotes")] : [], canCreateVault: allowed };
  const credential = () => { const captured = generation; return () => captured === generation; };
  const getVaults = vi.fn(() => projection);
  const vaults = createVaultState({ prefix, captureCredential: credential, io: { getVaults,
    getStatus: () => ({}), bindVault: target => ({ getConfig: () => ({ vaultId: target.id, capabilities }) }),
  } });
  const history = createMemoryHistory(prefix);
  const router = createClientRouter({ history, prefix, vaults: () => vaults, setTitle() {}, publishFact() {}, routeTable: [
    { path: "/", name: "home", component: { render() {} } },
    { path: "/:path(.*)", name: "note", component: { render() {} } },
  ] });
  expect(await router.push(old ? "/family/Same?keep=1#view" : "/")).toBeUndefined();
  function captureRoute() {
    const route = router.currentRoute.value;
    return { href: prefix + route.fullPath, current: () => router.currentRoute.value === route };
  }
  const navigate = vi.fn(async (href, { replace, force, vaultId, current }) => {
    events.push([replace ? "replace" : "push", href, vaultId]);
    const target = appRelativePath(href, history.base);
    const stop = router.beforeResolve(to => to.fullPath !== target || current() && to.meta.vaultRoute?.target?.id === vaultId);
    try {
      const failure = await router[replace ? "replace" : "push"](force ? { path: target, force } : target);
      return !failure && vaults.snapshot().selected?.id === vaultId;
    } finally { stop(); }
  });
  const send = vi.fn();
  const http = vi.fn(({ method, url, data, params }) => { events.push([method, url, data, params]); return send(data); });
  const io = createIdentityApi({ prefix, http: { request: http }, tokens: { getStoredToken: () => "credential" } });
  const form = createVaultCreationState({ postVault: io.postVault, prefix, vaults, captureCredential: credential, captureRoute, navigate,
    newOperationId: () => [firstId, secondId][calls++], ...overrides });
  return { form, send, events, router, vaults, getVaults, navigate, captureRoute,
    publish(name = "family", availability = "active", id = "new", mode = "named") {
      projection.layout = { mode, revision: 2 }; projection.vaults = [...projection.vaults, entry(id, name, availability)];
    },
    retireCredential() { generation++; },
    async close() { history.destroy(); await form.dispose(); await vaults.dispose(); },
  };
}

it("uses the shared name contract and instance create capability without any vault membership", async () => {
  const f = await fixture();
  try {
    expect(f.vaults.snapshot()).toMatchObject({ vaults: [], selected: null, canCreateVault: true });
    expect(f.form.snapshot()).toMatchObject({ everybodyElse: "none", everybodyElseChoices: ["none", "view", "edit"], canSubmit: false });
    expect(f.form.setEverybodyElse("admin")).toBe(false);
    expect(f.form.setName({ toString: () => "family" })).toBe(false);
    for (const name of ["_", "Family", "a/b", " family", "1family"]) {
      f.form.setName(name);
      expect(f.form.snapshot().nameValid).toBe(false);
      expect(f.form.submit()).toBe(false);
    }
    for (const name of ["metadata", "my__notes", "family_2"]) {
      f.form.setName(name);
      expect(f.form.snapshot().canSubmit).toBe(true);
    }
    f.form.setName("family");
    f.send.mockImplementation(() => { f.publish(); return { data: registered }; });
    expect(await f.form.submit()).toBe(true);
    expect(f.events).toEqual([["post", "vaults", create("family"), undefined], ["push", "/p/family/", "new"]]);
    expect(f.form.snapshot()).toMatchObject({ phase: "opened", receipt: registered, canSubmit: false, canRetry: false });
    expect([f.captureRoute().href, f.vaults.snapshot().selected.id]).toEqual(["/p/family/", "new"]);
  } finally { await f.close(); }
});

it("does not let a session without the instance create capability prepare or send a request", async () => {
  const f = await fixture({ allowed: false });
  try {
    expect(f.form.setName("family")).toBe(false);
    expect(f.form.submit()).toBe(false);
    expect(f.events).toEqual([]);
  } finally { await f.close(); }
});

it("guards the same root URL again when the first globnotes vault replaces the empty picker", async () => {
  const f = await fixture();
  try {
    expect([f.captureRoute().href, f.vaults.snapshot().selected]).toEqual(["/p/", null]);
    f.form.setName("globnotes");
    f.send.mockImplementationOnce(() => {
      f.publish("globnotes", "active", "new", "root");
      return { data: { ...registered, canonicalUrl: "/p/" } };
    });
    expect(await f.form.submit()).toBe(true);
    expect([f.captureRoute().href, f.vaults.snapshot().selected.id]).toEqual(["/p/", "new"]);
    expect(f.events).toEqual([["post", "vaults", create("globnotes"), undefined], ["replace", "/p/", "new"]]);
  } finally { await f.close(); }
});

it("requires explicit adopt using the inspected name, level, operation ID and opaque confirmation", async () => {
  const f = await fixture();
  try {
    f.form.setName("family"); f.form.setEverybodyElse("view");
    f.send.mockRejectedValueOnce(refused(409, adoption("folder-confirmation")))
      .mockImplementationOnce(() => { f.publish(); return { data: registered }; });
    await f.form.submit();
    const summary = f.form.snapshot().adoption;
    expect(summary).toEqual({ operationId: firstId, name: "family", everybodyElse: "view" });
    expect(f.events).toEqual([["post", "vaults", create("family", "view"), undefined]]);
    expect(f.form.adopt({ ...summary })).toBe(false);
    expect(await f.form.adopt(summary)).toBe(true);
    expect(f.events).toEqual([
      ["post", "vaults", create("family", "view"), undefined],
      ["post", "vaults", { ...create("family", "view"), action: "adopt", confirmation: "folder-confirmation" }, undefined],
      ["push", "/p/family/", "new"],
    ]);
  } finally { await f.close(); }
});

it("Cancel retains the form; Choose another name drops the prompt and the new name gets a new ID", async () => {
  const f = await fixture();
  try {
    f.form.setName("family"); f.form.setEverybodyElse("edit");
    f.send.mockRejectedValueOnce(refused(409, adoption("first"))).mockRejectedValueOnce(refused(409, adoption("second")))
      .mockImplementationOnce(() => { f.publish("archive"); return { data: { ...registered, operationId: secondId, canonicalUrl: "/p/archive/" } }; });
    await f.form.submit();
    const obsolete = f.form.snapshot().adoption;
    expect(f.form.cancel(obsolete)).toBe(true);
    expect(f.form.snapshot()).toMatchObject({ phase: "form", name: "family", everybodyElse: "edit", adoption: null });
    await f.form.submit();
    const latest = f.form.snapshot().adoption;
    expect(f.form.adopt(obsolete)).toBe(false);
    expect(f.form.chooseAnotherName(latest)).toBe(true);
    expect(f.form.snapshot()).toMatchObject({ phase: "form", name: "family", everybodyElse: "edit", adoption: null });
    f.form.setName("archive");
    expect(await f.form.submit()).toBe(true);
    expect(f.events).toEqual([
      ["post", "vaults", create("family", "edit"), undefined], ["post", "vaults", create("family", "edit"), undefined],
      ["post", "vaults", create("archive", "edit", secondId), undefined], ["push", "/p/archive/", "new"],
    ]);
  } finally { await f.close(); }
});

it("does not reuse stale consent after a conflict; status can clear the refusal for fresh inspection", async () => {
  const f = await fixture();
  try {
    f.form.setName("family");
    f.send.mockRejectedValueOnce(refused(409, adoption("stale")))
      .mockRejectedValueOnce(refused(409, { detail: "Vault creation conflicts with the current operation or folder." }))
      .mockRejectedValueOnce(missing()).mockRejectedValueOnce(refused(409, adoption("fresh")))
      .mockImplementationOnce(() => { f.publish(); return { data: registered }; });
    await f.form.submit();
    const stale = f.form.snapshot().adoption;
    expect(await f.form.adopt(stale)).toBe(false);
    expect(f.form.snapshot()).toMatchObject({ phase: "uncertain", issue: "adoption_conflict", adoption: null, canRetry: false });
    await f.form.review();
    expect(f.form.snapshot()).toMatchObject({ phase: "form", name: "family", operationId: firstId });
    await f.form.submit();
    expect(f.form.adopt(stale)).toBe(false);
    expect(await f.form.adopt(f.form.snapshot().adoption)).toBe(true);
    expect(f.send.mock.calls.map(([body]) => body)).toEqual([
      create("family"), { ...create("family"), action: "adopt", confirmation: "stale" }, status,
      create("family"), { ...create("family"), action: "adopt", confirmation: "fresh" },
    ]);
  } finally { await f.close(); }
});

it.each([
  ["Vault requires explicit v2 import.", "import_required"],
  ["Vault state requires reconciliation before adoption.", "reconciliation_required"],
])("reports a blocked create/adopt without adding any destructive operation: %s", async (detail, issue) => {
  const f = await fixture();
  try {
    f.form.setName("family");
    f.send.mockRejectedValueOnce(refused(409, { detail })).mockRejectedValueOnce(missing());
    await f.form.submit();
    expect(f.form.snapshot()).toMatchObject({ issue, receipt: null, adoption: null, canSubmit: false });
    await f.form.review();
    expect(f.form.snapshot()).toMatchObject({ issue, phase: "form", receipt: null, adoption: null, canRetry: false });
    expect(f.send.mock.calls).toEqual([[create("family")], [status]]);
  } finally { await f.close(); }
});

it("reviews a lost committed create without replay, editing its pending form, or inventing a second ID", async () => {
  const f = await fixture();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  try {
    f.form.setName("family");
    f.send.mockImplementationOnce(async () => { f.publish(); entered.resolve(); await release.promise; throw new Error("reply lost"); })
      .mockResolvedValueOnce({ data: registered });
    const writing = f.form.submit();
    await boundedMilestone(entered.promise, "create has reached transport");
    expect(f.form.snapshot()).toMatchObject({ busy: "create", canLeave: false, editable: false, canReview: false });
    expect(f.form.submit()).toBe(false);
    const leaving = f.form.settle();
    release.resolve();
    expect(await writing).toBe(false);
    expect(await leaving).toBe(false);
    expect(f.form.snapshot()).toMatchObject({ phase: "uncertain", name: "family", operationId: firstId, canReview: true, canRetry: true });
    expect(f.form.setName("different")).toBe(false);
    expect(await f.form.review()).toBe(true);
    expect(f.events).toEqual([["post", "vaults", create("family"), undefined], ["post", "vaults", status, undefined], ["push", "/p/family/", "new"]]);
    expect(await f.form.settle()).toBe(true);
  } finally { release.resolve(); await f.close(); }
});

it("a missing receipt or pending effects do not resolve a lost adopt; explicit retry sends the same frozen intent", async () => {
  const f = await fixture();
  try {
    f.form.setName("family"); f.form.setEverybodyElse("edit");
    f.send.mockRejectedValueOnce(refused(409, adoption("consent"))).mockRejectedValueOnce(new Error("lost"))
      .mockRejectedValueOnce(missing()).mockResolvedValueOnce({ data: pending })
      .mockImplementationOnce(() => { f.publish(); return { data: registered }; });
    await f.form.submit(); await f.form.adopt(f.form.snapshot().adoption);
    await f.form.review();
    expect(f.form.snapshot()).toMatchObject({ issue: "status_not_found", canRetry: true, canLeave: false });
    await f.form.review();
    expect(f.form.snapshot()).toMatchObject({ issue: "operation_pending", receipt: pending, canRetry: true, canLeave: false });
    expect(await f.form.retry()).toBe(true);
    const adopt = { ...create("family", "edit"), action: "adopt", confirmation: "consent" };
    expect(f.send.mock.calls).toEqual([[create("family", "edit")], [adopt], [status], [status], [adopt]]);
    expect(f.send.mock.calls[4][0]).toBe(f.send.mock.calls[1][0]);
    expect(f.form.snapshot().phase).toBe("opened");
  } finally { await f.close(); }
});

it("after a lost adopt and expired consent, an explicit fresh inspection stays on the original ID", async () => {
  const f = await fixture();
  try {
    f.form.setName("family");
    f.send.mockRejectedValueOnce(refused(409, adoption("expired"))).mockRejectedValueOnce(new Error("lost"))
      .mockRejectedValueOnce(refused(409, { detail: "Vault creation conflicts with the current operation or folder." }))
      .mockRejectedValueOnce(missing()).mockRejectedValueOnce(refused(409, adoption("renewed")));
    await f.form.submit();
    const stale = f.form.snapshot().adoption;
    await f.form.adopt(stale);
    await f.form.retry();
    await f.form.review();
    expect(f.form.snapshot()).toMatchObject({ canInspectAgain: true, canRetry: false, canLeave: false, operationId: firstId });
    expect(f.form.submit()).toBe(false);
    expect(await f.form.inspectAgain()).toBe(true);
    expect(f.form.snapshot()).toMatchObject({ canAdopt: true, operationId: firstId });
    expect(f.form.adopt(stale)).toBe(false);
    const oldAdopt = { ...create("family"), action: "adopt", confirmation: "expired" };
    expect(f.send.mock.calls).toEqual([[create("family")], [oldAdopt], [oldAdopt], [status], [create("family")]]);
  } finally { await f.close(); }
});

it("awaits dirty and pending work before a layout-changing create, then canonicalizes the retained note by ID", async () => {
  const f = await fixture({ old: true });
  const entered = Promise.withResolvers(), released = Promise.withResolvers(), saving = Promise.withResolvers(), saved = Promise.withResolvers();
  let draft = "unsaved old note", stillPending = true;
  const unregister = registerSessionParticipant("note", {
    settlePending() { if (!stillPending) return true; entered.resolve(); return released.promise; },
    hasUnsavedChanges: () => !!draft, requestDecision: () => "save",
    async save() { saving.resolve(); await saved.promise; f.events.push(["saved", f.vaults.snapshot().selected.id, draft]); draft = ""; return true; },
  });
  try {
    f.form.setName("family");
    f.send.mockImplementation(() => { f.publish(); return { data: registered }; });
    const creating = f.form.submit();
    await boundedMilestone(entered.promise, "settling old pending note");
    expect([f.events, f.captureRoute().href, f.form.snapshot().canLeave]).toEqual([[], "/p/family/Same?keep=1#view", false]);
    stillPending = false; released.resolve(true);
    await boundedMilestone(saving.promise, "saving old draft");
    expect(f.events).toEqual([]);
    saved.resolve();
    expect(await creating).toBe(true);
    expect(f.events).toEqual([
      ["saved", "old", "unsaved old note"], ["post", "vaults", create("family"), undefined],
      ["replace", "/p/globnotes/family/Same?keep=1#view", "old"], ["push", "/p/family/", "new"],
    ]);
  } finally { released.resolve(false); saved.resolve(); unregister(); await f.close(); }
});

it("Cancel at pre-create departure keeps the old route, dirty draft and form without sending", async () => {
  const f = await fixture({ old: true });
  const discard = vi.fn();
  const unregister = registerSessionParticipant("settings", { hasUnsavedChanges: () => true, requestDecision: () => "cancel", discard });
  try {
    f.form.setName("family"); f.form.setEverybodyElse("view");
    expect(await f.form.submit()).toBe(false);
    expect(f.form.snapshot()).toMatchObject({ name: "family", everybodyElse: "view", canSubmit: true, canLeave: true });
    expect([f.captureRoute().href, f.vaults.snapshot().selected.id, f.events, discard.mock.calls]).toEqual(["/p/family/Same?keep=1#view", "old", [], []]);
  } finally { unregister(); await f.close(); }
});

it("keeps a registered but unavailable receipt and updates the retained old URL without opening the new vault", async () => {
  const f = await fixture({ old: true });
  try {
    f.form.setName("family");
    const unavailable = { ...registered, status: "registered_unavailable", reason: "open_failed", effects: { ...registered.effects, available: false } };
    f.send.mockImplementation(() => { f.publish("family", "unavailable"); return { data: unavailable }; });
    await f.form.submit();
    expect(f.form.snapshot()).toMatchObject({ phase: "created_unavailable", issue: null, receipt: unavailable, canSubmit: false, canReview: false, canRetry: false });
    expect(f.events).toEqual([["post", "vaults", create("family"), undefined], ["replace", "/p/globnotes/family/Same?keep=1#view", "old"]]);
    expect(f.captureRoute().href).toBe("/p/globnotes/family/Same?keep=1#view");
  } finally { await f.close(); }
});

it.each(["refresh_failed", "navigation_failed"])("keeps a committed receipt and independent destination on %s", async issue => {
  const f = await fixture({ old: true });
  const stop = f.router.beforeResolve(to => to.fullPath !== "/family/");
  try {
    f.form.setName("family");
    f.send.mockImplementation(() => { f.publish(); return { data: registered }; });
    if (issue === "refresh_failed") f.getVaults.mockRejectedValueOnce(new Error("registry unavailable"));
    expect(await f.form.submit()).toBe(false);
    expect(f.form.snapshot()).toMatchObject({ phase: "created_navigation_failed", issue, receipt: registered, canSubmit: false, canReview: false, canRetry: false });
    expect(f.form.retry()).toBe(false);
    expect(f.send.mock.calls).toEqual([[create("family")]]);
    expect([f.captureRoute().href, f.vaults.snapshot().selected.id]).toEqual([
      issue === "refresh_failed" ? "/p/family/Same?keep=1#view" : "/p/globnotes/family/Same?keep=1#view", "old",
    ]);
  } finally { stop(); await f.close(); }
});

it("does not reinterpret the returned URL as authority to open a different stable vault ID", async () => {
  const f = await fixture();
  try {
    f.form.setName("family");
    f.send.mockImplementation(() => { f.publish("family", "active", "other"); return { data: registered }; });
    expect(await f.form.submit()).toBe(false);
    expect(f.form.snapshot()).toMatchObject({ phase: "created_navigation_failed", receipt: registered });
    expect(f.navigate.mock.calls).toEqual([]);
    expect(f.vaults.snapshot().selected).toBeNull();
  } finally { await f.close(); }
});

it("does not let a mismatched receipt unlock a second create", async () => {
  const f = await fixture();
  try {
    f.form.setName("family");
    f.send.mockResolvedValueOnce({ data: { ...registered, operationId: secondId } });
    expect(await f.form.submit()).toBe(false);
    expect(f.form.snapshot()).toMatchObject({ phase: "uncertain", issue: "outcome_unknown", receipt: null, operationId: firstId });
    expect(f.form.submit()).toBe(false);
    expect(f.events).toEqual([["post", "vaults", create("family"), undefined]]);
  } finally { await f.close(); }
});

it("does not bypass the router's departure guards if new edits arrive while creating", async () => {
  const f = await fixture({ old: true });
  let draft = "";
  const decisions = [];
  const unregister = registerSessionParticipant("settings", {
    hasUnsavedChanges: () => !!draft,
    requestDecision() { decisions.push(draft); return "cancel"; },
  });
  try {
    f.form.setName("family");
    f.send.mockImplementation(() => { f.publish(); draft = "new unsaved edit"; return { data: registered }; });
    expect(await f.form.submit()).toBe(false);
    expect([decisions, draft, f.captureRoute().href, f.vaults.snapshot().selected.id]).toEqual([
      ["new unsaved edit"], "new unsaved edit", "/p/globnotes/family/Same?keep=1#view", "old",
    ]);
    expect(f.form.snapshot()).toMatchObject({ phase: "created_navigation_failed", receipt: registered, canRetry: false });
  } finally { unregister(); await f.close(); }
});

it.each(["credential", "dispose", "route"])("rejects late follow-up effects after %s retirement", async retire => {
  const f = await fixture({ old: true });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const listener = vi.fn();
  try {
    f.form.subscribe(listener);
    f.form.setName("family");
    f.send.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    const creating = f.form.submit();
    await boundedMilestone(entered.promise, "write waiting for acknowledgement");
    if (retire === "credential") f.retireCredential();
    else if (retire === "dispose") void f.form.dispose();
    else expect(await f.router.push("/Another")).toBeUndefined();
    listener.mockClear();
    release.resolve({ data: registered });
    expect(await creating).toBe(false);
    expect(f.events).toEqual([["post", "vaults", create("family"), undefined]]);
    expect(f.getVaults.mock.calls).toEqual([[{ departureSettled: true }]]);
    if (retire === "route") expect(f.form.snapshot()).toMatchObject({ phase: "created_navigation_failed", issue: "route_changed", receipt: registered });
    else {
      expect(f.form.snapshot()).toMatchObject({ receipt: null, operationId: null, canCreateVault: false });
      expect(listener.mock.calls).toEqual([]);
    }
  } finally { release.resolve({ data: registered }); await f.close(); }
});
