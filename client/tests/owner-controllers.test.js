// SPDX-License-Identifier: LGPL-3.0-only
import { afterEach, describe, expect, it, vi } from "vitest";
import { computed, ref } from "vue";
import { flushPromises } from "@vue/test-utils";
import { TOPICS } from "../bus/index.js";
import { createDriverSettings } from "../driverSettingsController.js";
import { createOwnerControllers } from "../ownerControllers.js";
import { createPluginInventoryController } from "../pluginInventoryController.js";
import { createPluginPermissionController } from "../pluginPermissionController.js";
vi.mock("../api.js", () => ({ getDrivers: vi.fn(), openVaultChanges: vi.fn() }));

const closes = [];
afterEach(() => { for (const close of closes.splice(0)) close(); vi.useRealTimers(); });
const lost = () => Error("Network Error");

describe("one controller per account and vault", () => {
  function owners() {
    const owner = ref("alpha"), open = new Set(), events = [];
    const set = createOwnerControllers({ ownerKey: () => owner.value, create(isCurrent) {
      const name = owner.value; events.push(`create ${name}`);
      return { name, isCurrent, deactivate: () => events.push(`deactivate ${name}`), retains: () => open.has(name), dispose: () => events.push(`dispose ${name}`) };
    } });
    closes.push(set.dispose); return { set, owner, open, events };
  }
  it("keeps the one with open work for its owner's return and disposes a clean one", () => {
    const f = owners(), alpha = f.set.current; f.open.add("alpha");
    f.owner.value = "beta"; const beta = f.set.current;
    expect([alpha.isCurrent(), beta.isCurrent()]).toEqual([false, true]);
    f.owner.value = "alpha";
    expect([f.set.current === alpha, alpha.isCurrent(), beta.isCurrent(), f.events]).toEqual([true, true, false,
      ["create alpha", "create beta", "deactivate alpha", "deactivate beta", "dispose beta"]]);
  });
  it("a view follows the current one, and disposal ends all of them", () => {
    const f = owners(), name = computed(() => f.set.current.name); f.open.add("alpha"); expect(name.value).toBe("alpha");
    f.owner.value = "beta"; expect(name.value).toBe("beta");
    f.set.dispose(); f.owner.value = "gamma";
    expect(f.events.slice(-2).sort()).toEqual(["dispose alpha", "dispose beta"]);
  });
});

const instance = { id: "home", label: "Home", plugin: "s", revision: 1, enabled: true, settings: { url: "old" }, secrets: [], status: "idle", attention: null, lastSync: null, nextRetry: null,
  declaration: { settings: [{ key: "url", label: "URL", type: "text", default: "" }], secrets: [], capabilities: {} } };
function sync() {
  const session = ref("1 r1"), events = new Map(), view = { revision: 1, plugins: [{ id: "s", name: "S" }], notice: null, instances: [instance] };
  const read = vi.fn(async () => structuredClone(view)), send = vi.fn(), update = vi.fn();
  const controller = createDriverSettings({ read, sync: send, update, getSession: () => session.value, subscribe: (topic, call) => { events.set(topic, call); return () => {}; },
    acquireChanges: () => () => {}, unload: { set() {}, dispose() {} } });
  closes.push(controller.dispose); return { controller, session, events, view, read, send, update, async open() { controller.activate(); await flushPromises(); } };
}
describe("Sync across sessions of the same account and vault", () => {
  it("offers Add again once an access change was read", async () => {
    const f = sync(), add = computed(() => f.controller.state.canAdd); await f.open(); expect(add.value).toBe(true);
    const read = Promise.withResolvers(); f.read.mockReturnValueOnce(read.promise); f.session.value = "2 r2"; await flushPromises();
    expect([add.value, f.read.mock.calls.length]).toEqual([false, 2]);
    read.resolve(structuredClone(f.view)); await flushPromises();
    expect([add.value, f.controller.startAdd()]).toEqual([true, true]);
  });
  it("offers Add again although the change was first seen without a session", async () => {
    const f = sync(), add = computed(() => f.controller.state.canAdd); await f.open(); expect(add.value).toBe(true);
    f.session.value = null; await flushPromises(); expect([add.value, f.read.mock.calls.length]).toEqual([false, 1]);
    f.session.value = "3 r2"; await flushPromises(); expect(add.value).toBe(true);
  });
  it("keeps typed edits and an unknown action, and a new check answers it", async () => {
    const f = sync(); await f.open(); f.send.mockRejectedValue(lost()); await f.controller.syncNow("home"); await flushPromises(); f.controller.edit("home", "url", "typed");
    f.session.value = "2 r2"; await flushPromises();
    expect([f.controller.state.unknown, f.controller.state.error, f.controller.state.instances[0].fields[0].value]).toEqual([true, "", "typed"]);
    expect([await f.controller.review(), f.controller.state.unknown, f.controller.state.instances[0].fields[0].value, f.send.mock.calls.length]).toEqual([true, false, "typed", 1]);
  });
  it("accepts the late reply of a write that an earlier session sent", async () => {
    vi.useFakeTimers(); const f = sync(), wire = Promise.withResolvers(); f.controller.activate(); await vi.advanceTimersByTimeAsync(0);
    f.controller.edit("home", "url", "typed"); f.update.mockReturnValue(wire.promise); void f.controller.save("home"); await vi.advanceTimersByTimeAsync(5001);
    expect(f.controller.state.unknown).toBe(true); f.session.value = "2 r2"; await vi.advanceTimersByTimeAsync(0);
    wire.resolve({ id: "home", revision: 2 }); await vi.advanceTimersByTimeAsync(0);
    expect([f.controller.state.unknown, f.controller.hasWork()]).toEqual([false, false]);
  });
  it("neither reads, checks nor writes without a session or while inactive", async () => {
    const f = sync(); await f.open(); f.send.mockRejectedValue(lost()); await f.controller.syncNow("home"); await flushPromises(); const reads = f.read.mock.calls.length;
    f.controller.deactivate(); f.session.value = null; f.events.get(TOPICS.VAULT_DRIVERS)();
    expect([await f.controller.review(), await f.controller.refresh(), f.controller.syncNow("home"), f.read.mock.calls.length - reads, f.controller.state.unknown]).toEqual([false, false, false, 0, true]);
    f.session.value = "4"; expect([await f.controller.review(), f.read.mock.calls.length - reads]).toEqual([false, 0]);
    f.controller.activate(); await flushPromises(); expect([await f.controller.review(), f.controller.state.unknown]).toEqual([true, false]);
  });
});

describe("Plugin switches across sessions of the same account and vault", () => {
  function inventory() {
    const session = ref("1"), catalog = { policy: { revision: 0, signature: "p" }, plugins: [{ id: "probe" }] };
    const writePolicy = vi.fn(async () => { throw lost(); }), refreshCatalog = vi.fn(async () => ({ status: "accepted", catalog }));
    const controller = createPluginInventoryController({ getCatalog: () => catalog, getSession: () => session.value, writable: () => true,
      captureOwner() { const own = session.value; return { current: () => own === session.value }; }, acknowledge() {}, writeEnabled: vi.fn(), writePolicy, refreshCatalog });
    closes.push(controller.dispose); return { controller, session, writePolicy, refreshCatalog };
  }
  it("a check in the new session answers for the old one, and an explicit Retry works again", async () => {
    const f = inventory(); await f.controller.setAutoEnable(false); f.session.value = "2";
    expect([await f.controller.review(), f.controller.snapshot()]).toEqual([true, expect.objectContaining({ unknown: true, reviewed: true, canRetry: true, canDiscard: true })]);
    f.writePolicy.mockResolvedValue({ policy: { revision: 0, signature: "p" } });
    expect([await f.controller.retry(), f.controller.hasWork()]).toEqual([true, false]);
  });
  it("does not check without a session, nor accept an answer that crossed a change", async () => {
    const f = inventory(); await f.controller.setAutoEnable(false); f.session.value = null;
    expect([await f.controller.review(), f.refreshCatalog.mock.calls.length]).toEqual([false, 0]);
    f.session.value = "2"; const read = Promise.withResolvers(); f.refreshCatalog.mockReturnValueOnce(read.promise); const review = f.controller.review(); f.session.value = "3";
    read.resolve({ status: "accepted", catalog: { policy: { revision: 0, signature: "p" } } });
    expect([await review, f.controller.snapshot().reviewed]).toEqual([false, false]);
  });
});

describe("Plugin permissions belong to an account in a vault", () => {
  const view = { pluginId: "p", revision: 1, signature: "s", requestSourceKey: "k", requestSourceRevision: 1, source: { key: "k", revision: 1 }, allowNetwork: false, approvedNetwork: [], approvedImports: [], rows: [], pendingRequests: [] };
  const request = { id: "r", pluginId: "p", state: "pending", kind: "network", scopes: [], source: view.source };
  function permissions() {
    const io = { readView: vi.fn(async () => { throw lost(); }), writeView: vi.fn(async () => { throw lost(); }), readPending: vi.fn(async () => []), decideRequest: vi.fn() };
    const controller = createPluginPermissionController(io); closes.push(controller.dispose);
    const enter = (key, owner) => { controller.setSession(key, { owner, active: true, canWrite: true }); controller.reconcile({ plugins: [{ id: "p", runtime: { server: true }, permissions: view }] }); };
    enter("1", "alpha"); return { controller, ...io, enter, unknown: () => { const { unknown, draft } = controller.snapshot("p"); return [unknown, draft?.intent.value ?? null, controller.hasWork()]; } };
  }
  it("an unknown write waits for its own vault and is checked there", async () => {
    const f = permissions(); await f.controller.setMaster("p", true); expect(f.unknown()).toEqual([true, true, true]);
    f.enter("2", "beta"); expect(f.unknown()).toEqual([false, null, false]);
    f.enter("3", "alpha"); expect(f.unknown()).toEqual([true, true, true]);
    f.readView.mockResolvedValue(view); expect([await f.controller.review("p"), f.controller.snapshot("p").readBack]).toEqual([true, true]);
  });
  it("an unknown write survives an access change, also one that happens while it runs", async () => {
    const f = permissions(), wire = Promise.withResolvers(); f.writeView.mockReturnValueOnce(wire.promise); const saving = f.controller.setMaster("p", true); await flushPromises();
    f.enter("2", "alpha"); wire.reject(lost());
    expect([await saving, f.unknown()]).toEqual([false, [true, true, true]]);
  });
  it("a request decision that was read back before an access change can still be checked while the server is gone", async () => {
    const f = permissions(), asked = { ...view, pendingRequests: [request] }; f.controller.reconcile({ plugins: [{ id: "p", runtime: { server: true }, permissions: asked }] });
    f.decideRequest.mockRejectedValue(lost()); f.readView.mockResolvedValue(asked); await f.controller.decide("p", request, "approve", true); expect(f.controller.snapshot("p").readBack).toBe(true);
    f.controller.setSession("2", { owner: "alpha", active: true, canWrite: true }); f.controller.reconcile({ plugins: [{ id: "p", runtime: { server: true } }] }); f.readView.mockRejectedValue(lost());
    expect([await f.controller.retry("p"), f.controller.snapshot("p")]).toEqual([false, expect.objectContaining({ unknown: true, readBack: false, error: "Network Error" })]);
  });
  it("a write that was saved while access changed is not kept", async () => {
    const f = permissions(), wire = Promise.withResolvers(); f.writeView.mockReturnValueOnce(wire.promise); const saving = f.controller.setMaster("p", true); await flushPromises();
    f.enter("2", "alpha"); wire.resolve({ view: { ...view, revision: 2, allowNetwork: true } });
    expect([await saving, f.unknown(), f.controller.snapshot("p").view.allowNetwork]).toEqual([false, [false, null, false], true]);
  });
  it("request choices and postponed requests still end with the session", () => {
    const f = permissions(); f.controller.editRequest(request, { allowNetwork: true }); f.controller.defer("r"); expect(f.controller.recoveryIds()).toEqual(["p"]);
    f.enter("2", "alpha"); f.controller.pendingRequests.value = [request];
    expect([f.controller.recoveryIds(), f.controller.requestChoices(request).edited]).toEqual([[], false]);
  });
});
