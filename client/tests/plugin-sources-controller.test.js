// SPDX-License-Identifier: LGPL-3.0-only
import { afterEach, describe, expect, it, vi } from "vitest";
import { ref, shallowRef } from "vue";
import { createPluginSourcesController, nextStep } from "../pluginSourcesController.js";
import { NEEDS_RESTART } from "../pluginSourceText.js";
import { blocked, PROCEED } from "../settingsDeparture.js";

const open = [];
afterEach(() => { for (const controller of open.splice(0)) controller.dispose(); vi.useRealTimers(); });
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const host = authority => ({ type: "host", authority }), none = { network: [], imports: [] };
const facts = { browserCode: false, styles: false, serverCode: true, filesRead: [], filesWritten: [], blocks: [], hears: [], sync: false, keepsVersions: false };
const shown = { allowNetwork: false, ...none };
const review = (changes = {}) => ({ id: "journal", name: "Daily journal", version: "1.1.0", author: "globnotes", description: "Notes.", source: "official", commit: "c1", fingerprint: "f1", runs: null,
  enabled: false, facts, more: [], connections: [{ scope: host("one.test"), kinds: ["network"], now: "new" }, { scope: host("two.test"), kinds: ["network"], now: "allowed" }],
  expected: "1.1.0", accepted: null, shown, policy: { revision: 3, signature: "s" }, ...changes });
const plugin = (source = {}, changes = {}) => ({ id: "journal", name: "Daily journal", origin: "source", enabled: true, permissions: { effectiveNetwork: [host("two.test")], effectiveImports: [] },
  source: { id: "official", version: "1.1.0", code: "ready", review: null, ...source }, ...changes });
const list = (plugins = [], changes = {}) => ({ storage: "ready", notAccepted: [], plugins, policy: { revision: 3, signature: "s" }, ...changes });
const waiting = list([], { notAccepted: [{ id: "journal", name: "Daily journal", source: "official", version: "1.1.0", fingerprint: "f1" }] });
const reply = (changes = {}) => ({ accepted: true, allowed: { network: [host("two.test")], imports: [] }, dropped: none, shown, policy: { revision: 4, signature: "n" }, ...changes });
const fails = (status, data) => Object.assign(Error(`HTTP ${status}`), { response: { status, data } });
const lost = () => Error("Network Error");
const turnOn = { id: "journal", name: "Daily journal", version: "1.1.0", fingerprint: "f1" }, other = { id: "draw", name: "Drawings", version: "2.0.0", fingerprint: "d2" };
const download = { id: "journal", name: "Daily journal", version: "1.1.0", source: "official", commit: "c1" };
const saidLost = { name: "unknown", left: false, checking: false, waiting: false };
const later = "If the server was still saving, this changes by itself.";

/** `read`: what the next catalog read gives; false if the server is gone, null if the page is hidden. */
function fixture({ catalog = waiting, ...adapters } = {}) {
  const current = shallowRef(catalog), session = ref("s1"), writable = ref(true), server = { list: null, owner: true };
  const io = { browse: vi.fn(async source => ({ source, commit: "c1", plugins: [] })), readReview: vi.fn(async () => review()), install: vi.fn(async () => reply()), accept: vi.fn(async () => reply()), acknowledge: vi.fn(),
    refreshCatalog: vi.fn(async () => {
      if (server.list === false) return { status: "error" };
      if (!current.value && !server.list) return { status: "inactive" };
      current.value = { ...server.list ?? current.value }; return { status: "accepted", catalog: current.value };
    }), ...adapters };
  const controller = createPluginSourcesController({ ...io, getCatalog: () => current.value, getSession: () => session.value, writable: () => writable.value, captureOwner: () => ({ current: () => server.owner }) });
  open.push(controller);
  const step = () => controller.snapshot().step, notice = () => controller.snapshot().notice;
  return { controller, io, server, current, session, writable, step, notice, lists: () => controller.snapshot().lists, said: () => notice() && [notice().id, notice().tone, notice().text],
    async opened(target = turnOn) { await controller.openReview(target); expect(step().name).toBe("review"); return step(); },
    async unknown() { await controller.openReview(turnOn); io.accept.mockRejectedValueOnce(lost()); server.list = false; await controller.confirm(); await flush(); expect(step().name).toBe("unknown"); } };
}

describe("the table of steps", () => {
  const asked = { review: review(), ticks: [] }, target = { id: "a" }, request = Symbol("r");
  const steps = {
    idle: { name: "idle" }, opening: { name: "opening", target, asked: null }, rereading: { name: "opening", target, asked },
    review: { name: "review", target, asked, note: null, ended: false }, ended: { name: "review", target, asked, note: "n", ended: true },
    sending: { name: "sending", target, asked, request }, unknown: { name: "unknown", target, asked, request, left: false, checking: false, waiting: false },
  };
  const events = { pressed: { target: { id: "b" } }, reviewed: { asked }, closed: {}, cancelled: {}, dropped: {}, ticked: { key: "k" }, sent: { request }, outdated: {}, refused: { note: "why", ended: false }, lost: {},
    checking: { on: true }, waiting: { on: true }, left: {}, opened: {} };
  const allowed = {
    idle: { pressed: "opening" },
    opening: { pressed: "opening", reviewed: "review", closed: "idle", dropped: "idle" },
    rereading: { reviewed: "review", closed: "idle", cancelled: "idle", dropped: "idle" },
    review: { ticked: "review", sent: "sending", cancelled: "idle", dropped: "idle" },
    ended: { cancelled: "idle", dropped: "idle" },
    sending: { outdated: "opening", refused: "review", closed: "idle", lost: "unknown" },
    unknown: { closed: "idle", checking: "unknown", waiting: "unknown", left: "unknown" },
  };
  it.each(Object.keys(steps).flatMap(from => Object.keys(events).map(type => [from, type])))("%s: %s", (from, type) => {
    const next = nextStep(steps[from], { type, ...events[type] }), to = allowed[from][type];
    if (to) expect([next === steps[from], next.name]).toEqual([false, to]);
    else expect(next).toBe(steps[from]);
  });
  it("keeps the old review while it is read again, and the request while its outcome is unknown", () => {
    expect(nextStep(steps.sending, { type: "outdated" }).asked).toBe(asked);
    expect(nextStep(steps.sending, { type: "lost" }).request).toBe(request);
    expect(nextStep(steps.opening, { type: "pressed", target: { id: "b" } }).target).toEqual({ id: "b" });
    expect(nextStep({ ...steps.unknown, left: true }, { type: "opened" }).left).toBe(false);
  });
});

describe("opening a review", () => {
  it("reads it once, starts with what is allowed now, and sends the ticks once", async () => {
    const f = fixture(), held = Promise.withResolvers(); f.io.readReview.mockReturnValueOnce(held.promise);
    const reading = f.controller.openReview(turnOn); void f.controller.openReview(turnOn);
    expect([f.step().name, f.step().asked, f.io.readReview.mock.calls.map(([version]) => version)]).toEqual(["opening", null, [{ id: "journal", fingerprint: "f1" }]]);
    held.resolve(review()); await reading;
    expect([f.step().name, f.step().asked.ticks]).toEqual(["review", ["host:two.test"]]);
    f.controller.tick("host:one.test"); f.controller.tick("host:two.test");
    expect(f.step().asked.ticks).toEqual(["host:one.test"]);
    const wire = Promise.withResolvers(); f.io.accept.mockReturnValueOnce(wire.promise);
    const sending = f.controller.confirm(); void f.controller.confirm(); f.controller.cancel(); f.controller.tick("host:two.test"); await flush();
    expect([f.step().name, f.step().asked.ticks, f.io.accept.mock.calls]).toEqual(["sending", ["host:one.test"],
      [[{ id: "journal", fingerprint: "f1", revision: 3, signature: "s", allow: { network: [host("one.test")], imports: [] }, shown }]]]);
    f.server.list = list([plugin()]); wire.resolve(reply({ allowed: { network: [host("one.test")], imports: [] } })); await sending;
    expect([f.step().name, f.said(), f.io.acknowledge.mock.calls.map(([policy]) => policy), f.current.value.plugins.length]).toEqual(["idle", ["journal", "status", "The plugin is on."], [{ revision: 4, signature: "n" }], 1]);
  });
  it("another plugin's button ends the read that still runs", async () => {
    const f = fixture(), held = Promise.withResolvers(); f.io.readReview.mockReturnValueOnce(held.promise);
    void f.controller.openReview(turnOn); const { signal } = f.io.readReview.mock.calls[0][1];
    f.io.readReview.mockResolvedValueOnce(review({ id: "draw", fingerprint: "d2" })); await f.controller.openReview(other);
    held.resolve(review()); await flush();
    expect([signal.aborted, f.step().name, f.step().target.id, f.step().asked.review.id]).toEqual([true, "review", "draw", "draw"]);
  });
  it("a version that this vault uses already needs no review", async () => {
    const f = fixture(); f.io.readReview.mockResolvedValueOnce(review({ accepted: "f1", enabled: true })); await f.controller.openReview(turnOn);
    expect([f.step().name, f.said()]).toEqual(["idle", ["journal", "status", "This vault already uses 1.1.0."]]);
  });
  it.each([
    ["with a code", fails(409, { code: "plugin_folder_exists", detail: "x" }), "A folder on the server replaces it."],
    ["with a code that means read again", fails(409, { code: "plugin_version_missing", detail: "x" }), "The versions of this plugin were changed meanwhile."],
    ["of the source", fails(424, { code: "unreachable", detail: "x", source: "homelab" }), "Homelab can't be reached right now."],
    ["without an answer", lost(), "globnotes can't be reached right now."],
    ["with a proxy's page", fails(502, "<html>"), "globnotes can't be reached right now."],
    ["with a plain 404", fails(404, { detail: "Not Found" }), "globnotes can't be reached right now."],
  ])("a failure %s is said at the row", async (_name, error, text) => {
    const f = fixture(); f.io.readReview.mockRejectedValueOnce(error); await f.controller.openReview(turnOn);
    expect([f.step().name, f.said()]).toEqual(["idle", ["journal", "alert", text]]);
    await f.opened(); expect(f.notice()).toBeNull();
  });
  it.each([401, 403])("%s belongs to the app's sign-in", async status => {
    const f = fixture(); f.io.readReview.mockRejectedValueOnce(fails(status, { detail: "no" })); await f.controller.openReview(turnOn);
    expect([f.step().name, f.notice()]).toEqual(["idle", null]);
    await f.opened(); f.io.accept.mockRejectedValueOnce(fails(status, { code: "x", detail: "no" })); await f.controller.confirm();
    expect([f.step().name, f.notice()]).toEqual(["idle", null]);
  });
  it("cancel sends nothing", async () => {
    const f = fixture(); await f.opened(); f.controller.cancel();
    expect([f.step().name, f.io.accept.mock.calls, f.notice()]).toEqual(["idle", [], null]);
  });
  it("does nothing without the right to change plugins", async () => {
    const f = fixture(); f.writable.value = false; await f.controller.openReview(turnOn);
    f.writable.value = true; f.session.value = null; await f.controller.openReview(turnOn);
    expect([f.step().name, f.io.readReview.mock.calls]).toEqual(["idle", []]);
  });
  it.each([["session", f => { f.session.value = "s2"; }], ["access", f => { f.writable.value = false; }]])("a change of %s ends a read and an open review", async (_name, change) => {
    const f = fixture(), held = Promise.withResolvers(); await f.opened(); change(f); expect(f.step().name).toBe("idle");
    f.writable.value = true; f.io.readReview.mockReturnValueOnce(held.promise); void f.controller.openReview(turnOn); f.session.value = "s1"; f.writable.value = false;
    expect(f.io.readReview.mock.calls.at(-1)[1].signal.aborted).toBe(true);
    held.resolve(review()); await flush(); expect([f.step().name, f.notice()]).toEqual(["idle", null]);
  });
});

describe("a refused write", () => {
  const refused = (code, extra) => fails(409, { code, detail: "why", ...extra });
  it.each([["plugin_policy_conflict", "Plugins in this vault were changed meanwhile."], ["plugin_connections_changed", "This plugin's connections were changed meanwhile."], ["plugin_version_changed", "The versions of this plugin were changed meanwhile."]])("%s: reads the same version again and asks again", async (code, text) => {
    const f = fixture(); await f.opened(); f.controller.tick("host:one.test");
    const held = Promise.withResolvers(); f.io.readReview.mockReturnValueOnce(held.promise); f.io.accept.mockRejectedValueOnce(refused(code)); void f.controller.confirm(); await flush();
    expect([f.step().name, f.step().asked.ticks.length]).toEqual(["opening", 2]);
    const fresh = review({ policy: { revision: 9, signature: "fresh" }, connections: [] }); held.resolve(fresh); await flush();
    expect(f.step()).toMatchObject({ name: "review", ended: false, asked: { review: fresh, ticks: [] }, note: { text: `${text} This is how it is now. Please check it again.` } });
    expect(f.io.readReview.mock.calls.map(([version]) => version)).toEqual(Array(2).fill({ id: "journal", fingerprint: "f1" }));
    await f.controller.confirm(); expect(f.io.accept.mock.calls.map(([{ revision }]) => revision)).toEqual([3, 9]);
  });
  it("cancel while it is read again ends the read", async () => {
    const f = fixture(); await f.opened(); f.io.readReview.mockReturnValueOnce(new Promise(() => {})); f.io.accept.mockRejectedValueOnce(refused("plugin_policy_conflict")); void f.controller.confirm(); await flush();
    f.controller.cancel(); expect([f.step().name, f.io.readReview.mock.calls[1][1].signal.aborted]).toEqual(["idle", true]);
  });
  it("a second review that fails closes the dialog", async () => {
    const f = fixture(); await f.opened(); f.io.readReview.mockRejectedValueOnce(refused("plugin_version_missing")); f.io.accept.mockRejectedValueOnce(refused("plugin_policy_conflict")); await f.controller.confirm();
    expect([f.step().name, f.said()]).toEqual(["idle", ["journal", "alert", "The versions of this plugin were changed meanwhile."]]);
  });
  it("someone else was faster with the same version", async () => {
    const f = fixture(); await f.opened(); f.io.readReview.mockResolvedValueOnce(review({ accepted: "f1", enabled: true })); f.io.accept.mockRejectedValueOnce(refused("plugin_policy_conflict")); await f.controller.confirm();
    expect(f.said()).toEqual(["journal", "status", "This vault already uses 1.1.0."]);
  });
  it.each([
    ["stay", fails(424, { code: "unreachable", detail: "x" }), "Official can't be reached right now.", false],
    ["stay, a 4xx without a code", fails(413, "<html>"), "globnotes can't be reached right now.", false],
    ["end", refused("plugin_version_damaged"), "The copy on this server is damaged. Check for updates to install it again.", true],
    ["end, unknown code", refused("new_rule"), "why.", true],
  ])("%s", async (_name, error, text, ended) => {
    const f = fixture(); await f.opened(); f.io.accept.mockRejectedValueOnce(error); await f.controller.confirm();
    expect(f.step()).toMatchObject({ name: "review", ended, note: { text } });
    await f.controller.confirm(); expect([f.io.accept.mock.calls.length, f.step().name]).toEqual(ended ? [1, "review"] : [2, "idle"]);
    f.controller.cancel(); expect(f.step().name).toBe("idle");
  });
});

describe("installing", () => {
  const fresh = { fingerprint: null, expected: null }, update = { fingerprint: null, accepted: "f0", runs: "1.0.0", enabled: true, expected: "1.0.0" };
  const ready = async (changes, catalog) => { const f = fixture({ catalog }); f.io.readReview.mockResolvedValueOnce(review(changes)); await f.opened(download); return f; };
  const stored = { version: "1.1.0", fingerprint: "f1", state: "ready" }, changed = fails(409, { code: "plugin_version_changed", detail: "x" });
  it("reviews at the source and sends one install", async () => {
    const f = await ready(fresh, list()); f.io.install.mockResolvedValueOnce({ ...stored, accepted: false }); f.server.list = waiting; await f.controller.confirm();
    expect([f.io.readReview.mock.calls[0][0], f.io.install.mock.calls]).toEqual([{ source: "official", commit: "c1", id: "journal" },
      [[{ source: "official", commit: "c1", id: "journal", expected: null, accepted: null, allow: none, shown }]]]);
    expect([f.said(), f.io.acknowledge.mock.calls]).toEqual([["journal", "status", "Version 1.1.0 is on this server now."], []]);
  });
  it("a list that is out of date closes the review, and its source is read again", async () => {
    const f = await ready(fresh, list()); f.io.install.mockRejectedValueOnce(fails(409, { code: "unknown-commit", detail: "x", source: "official" })); await f.controller.confirm();
    expect([f.step().name, f.said()]).toEqual(["idle", ["journal", "alert", "The list from Official was out of date and has been read again."]]);
    await flush(); expect([f.io.browse.mock.calls.map(([source]) => source), f.lists().official.name]).toEqual([["official"], "listed"]);
  });
  it("also while the review opens; if the source fails now, that is said", async () => {
    const f = fixture({ catalog: list() }); f.io.readReview.mockRejectedValueOnce(fails(409, { code: "unknown-commit", detail: "x", source: "official" })); f.io.browse.mockRejectedValueOnce(fails(424, { code: "unreachable", detail: "x", source: "official" }));
    await f.controller.openReview(download); await flush();
    expect([f.step().name, f.said(), f.lists().official.name, f.io.install.mock.calls]).toEqual(["idle", ["journal", "alert", "Official can't be reached right now."], "failed", []]);
  });
  it("stored, but not turned on: reviews the stored version", async () => {
    const f = await ready(update, list([plugin({ version: "1.0.0" })])); f.io.install.mockResolvedValueOnce({ ...stored, accepted: false, code: "plugin_turned_off", detail: "x" }); f.io.readReview.mockResolvedValueOnce(review()); await f.controller.confirm();
    expect([f.io.readReview.mock.calls[1][0], f.step().name, f.step().note.text]).toEqual([{ id: "journal", fingerprint: "f1" }, "review", "The plugin was turned off meanwhile. This is how it is now. Please check it again."]);
  });
  it.each([
    ["uses it now", list([plugin()]), "This vault already uses 1.1.0."],
    ["has it now, off", list([plugin({}, { enabled: false })]), "This vault already has 1.1.0, turned off."],
  ])("changed meanwhile, and this vault %s", async (_name, now, text) => {
    const f = await ready(fresh, list()); f.io.install.mockRejectedValueOnce(changed); f.server.list = now; await f.controller.confirm();
    expect([f.step().name, f.said(), f.io.readReview.mock.calls.length]).toEqual(["idle", ["journal", "status", text], 1]);
  });
  it.each([
    ["waits for this vault", waiting], ["is an update here", list([plugin({ version: "1.0.0", review: { version: "1.1.0", fingerprint: "f1" } })])],
  ])("changed meanwhile, and it %s: no second download", async (_name, now) => {
    const f = await ready(fresh, list()); f.io.install.mockRejectedValueOnce(changed); f.server.list = now; await f.controller.confirm();
    expect([f.io.readReview.mock.calls[1][0], f.step().name]).toEqual([{ id: "journal", fingerprint: "f1" }, "review"]);
  });
  it("changed meanwhile, and it is only at the source: reads that, and ends if nothing is different", async () => {
    const f = await ready(fresh, list()); f.io.install.mockRejectedValueOnce(changed); f.io.readReview.mockResolvedValueOnce(review({ ...fresh, expected: "1.0.5" })); await f.controller.confirm();
    expect([f.io.readReview.mock.calls[1][0], f.step().ended]).toEqual([{ source: "official", commit: "c1", id: "journal" }, false]);
    f.io.install.mockRejectedValueOnce(changed); f.io.readReview.mockResolvedValueOnce(review({ ...fresh, expected: "1.0.5" })); await f.controller.confirm();
    expect([f.step().ended, f.step().note.text]).toEqual([true, "A newer version is already on this server, but its copy is damaged."]);
  });
});

describe("a write whose reply is lost", () => {
  it.each([
    ["done", list([plugin()]), ["journal", "status", "The plugin is on."]],
    ["not done", waiting, ["journal", "alert", `The plugin is not on. ${later}`]],
    ["the server needs a restart", list([], { storage: "needs-restart" }), ["journal", "alert", NEEDS_RESTART]],
  ])("is checked at once: %s", async (_name, now, said) => {
    const f = fixture(); await f.opened(); f.io.accept.mockRejectedValueOnce(lost()); f.server.list = now; await f.controller.confirm(); await flush();
    expect([f.step().name, f.said(), f.io.accept.mock.calls.length]).toEqual(["idle", said, 1]);
  });
  it.each([["a 500 without a code", () => Promise.reject(fails(500, "oops"))], ["a reply that can't be read", async () => "<html>"], ["an incomplete reply", async () => ({ accepted: true })]])("%s is unknown", async (_name, answer) => {
    const f = fixture(); await f.opened(); f.io.accept.mockImplementationOnce(answer); f.server.list = false; await f.controller.confirm(); await flush();
    expect(f.step()).toMatchObject(saidLost);
  });
  it("stays unknown until a check is answered, and offers nothing else", async () => {
    const f = fixture(); await f.unknown(); await f.controller.check(); await f.controller.openReview(other);
    // Another list may be older than the write.
    f.current.value = { ...waiting };
    expect([f.step(), f.io.readReview.mock.calls.length]).toMatchObject([saidLost, 1]);
    f.server.list = list([plugin()]); await f.controller.check(); expect(f.said()).toEqual(["journal", "status", "The plugin is on."]);
  });
  it("a list that arrives after the check's wait still answers it", async () => {
    vi.useFakeTimers(); const f = fixture(), read = Promise.withResolvers(); await f.controller.openReview(turnOn); f.io.accept.mockRejectedValueOnce(lost()); f.io.refreshCatalog.mockReturnValueOnce(read.promise); void f.controller.confirm();
    await vi.advanceTimersByTimeAsync(5_001); expect(f.step()).toMatchObject({ ...saidLost, waiting: true });
    f.current.value = list([plugin()]); expect([f.step().name, f.said()]).toEqual(["idle", ["journal", "status", "The plugin is on."]]);
    read.resolve({ status: "accepted", catalog: f.current.value }); await vi.advanceTimersByTimeAsync(0); expect(f.said()[2]).toBe("The plugin is on.");
  });
  it("a reader's list says nothing about versions, so it answers nothing", async () => {
    const reader = { plugins: [{ id: "journal", name: "Daily journal", enabled: true }], policy: { revision: 4, signature: "n" } };
    const f = fixture(); await f.unknown(); f.server.list = reader; await f.controller.check(); expect([f.step(), f.notice()]).toMatchObject([saidLost, null]);
    f.server.list = waiting; await f.controller.check(); const said = f.said(); expect(said[2]).toBe(`The plugin is not on. ${later}`);
    f.current.value = reader; expect(f.said()).toEqual(said);
  });
  it("the next list corrects what the check could not confirm", async () => {
    const f = fixture(); await f.unknown(); f.server.list = waiting; await f.controller.check(); expect(f.said()[2]).toBe(`The plugin is not on. ${later}`);
    f.current.value = list(); expect(f.said()[2]).toBe(`This page can't confirm that version 1.1.0 was saved. ${later}`);
    f.current.value = list([plugin()]); expect(f.said()).toEqual(["journal", "status", "The plugin is on."]);
    f.current.value = waiting; expect(f.said()[2]).toBe("The plugin is on.");
  });
  it("no reply for three minutes is unknown, and the late reply resolves it", async () => {
    vi.useFakeTimers(); const f = fixture(), wire = Promise.withResolvers(); await f.controller.openReview(turnOn); f.io.accept.mockReturnValueOnce(wire.promise); f.server.list = false; void f.controller.confirm();
    await vi.advanceTimersByTimeAsync(179_000); expect(f.step().name).toBe("sending");
    await vi.advanceTimersByTimeAsync(2_000); expect(f.step()).toMatchObject(saidLost);
    f.server.list = list([plugin()]); wire.resolve(reply({ allowed: none })); await vi.advanceTimersByTimeAsync(0);
    expect([f.step().name, f.said()]).toEqual(["idle", ["journal", "status", "The plugin is on. Still blocked: two.test. Open this plugin's row to allow it."]]);
  });
  it("a late refusal is said at the row", async () => {
    vi.useFakeTimers(); const f = fixture(), wire = Promise.withResolvers(); await f.controller.openReview(turnOn); f.io.accept.mockReturnValueOnce(wire.promise); f.server.list = false; void f.controller.confirm(); await vi.advanceTimersByTimeAsync(181_000);
    wire.reject(fails(409, { code: "plugin_policy_conflict", detail: "x" })); await vi.advanceTimersByTimeAsync(0);
    expect([f.step().name, f.said()]).toEqual(["idle", ["journal", "alert", "Plugins in this vault were changed meanwhile."]]);
  });
  it("a reply after the check only brings the list up to date", async () => {
    vi.useFakeTimers(); const f = fixture(), wire = Promise.withResolvers(); await f.controller.openReview(turnOn); f.io.accept.mockReturnValueOnce(wire.promise); void f.controller.confirm(); await vi.advanceTimersByTimeAsync(181_000);
    expect([f.step().name, f.said()[2]]).toEqual(["idle", `The plugin is not on. ${later}`]);
    await f.controller.openReview(other); const step = f.step(), reads = f.io.refreshCatalog.mock.calls.length; f.server.list = list([plugin()]); wire.resolve(reply()); await vi.advanceTimersByTimeAsync(0);
    expect([f.step(), f.notice(), f.io.acknowledge.mock.calls.length, f.io.refreshCatalog.mock.calls.length - reads]).toEqual([step, null, 1, 1]);
  });
  it("the dialog closes even if the list can't be read after a success", async () => {
    vi.useFakeTimers(); const f = fixture(); await f.controller.openReview(turnOn); f.io.refreshCatalog.mockReturnValueOnce(new Promise(() => {})); void f.controller.confirm();
    await vi.advanceTimersByTimeAsync(4_000); expect(f.step().name).toBe("sending"); await vi.advanceTimersByTimeAsync(1_001); expect([f.step().name, f.said()[2]]).toEqual(["idle", "The plugin is on."]);
  });
});

describe("a hidden page", () => {
  const hide = f => { f.current.value = null; f.server.owner = false; f.server.list = null; };
  it("the reply counts, and is not acknowledged to the runtime that ended", async () => {
    const f = fixture(), wire = Promise.withResolvers(); await f.opened(); f.io.accept.mockReturnValueOnce(wire.promise); void f.controller.confirm(); await flush(); hide(f);
    expect(f.step().name).toBe("sending"); wire.resolve(reply()); await flush();
    expect([f.step().name, f.said()[2], f.io.acknowledge.mock.calls]).toEqual(["idle", "The plugin is on.", []]);
  });
  it("keeps an open review", async () => {
    const f = fixture(); const step = await f.opened(); hide(f); f.current.value = list(); expect(f.step()).toBe(step);
  });
  it("a check waits for the next list, which answers it", async () => {
    const f = fixture(), wire = Promise.withResolvers(); await f.opened(); f.io.accept.mockReturnValueOnce(wire.promise); void f.controller.confirm(); await flush(); hide(f); wire.reject(lost()); await flush();
    expect(f.step()).toMatchObject({ ...saidLost, waiting: true });
    f.current.value = list([plugin()]); expect([f.step().name, f.said()]).toEqual(["idle", ["journal", "status", "The plugin is on."]]);
  });
  it("another session's list does not answer", async () => {
    const f = fixture(), wire = Promise.withResolvers(); await f.opened(); f.io.accept.mockReturnValueOnce(wire.promise); void f.controller.confirm(); await flush(); hide(f); wire.reject(lost()); await flush();
    f.session.value = "s2"; f.current.value = list([plugin()]); expect(f.step()).toMatchObject(saidLost);
  });
});

describe("leaving", () => {
  const page = { id: "core:plugins", label: "Plugins" };
  it("closes an open review and ends a read", async () => {
    const f = fixture(); await f.opened(); expect([await f.controller.resolveDeparture(), f.step().name]).toEqual([PROCEED, "idle"]);
    f.io.readReview.mockReturnValueOnce(new Promise(() => {})); void f.controller.openReview(turnOn);
    expect([await f.controller.resolveDeparture(), f.step().name, f.io.readReview.mock.calls[1][1].signal.aborted, f.controller.hasWork()]).toEqual([PROCEED, "idle", true, false]);
  });
  it("waits for a write, at most five seconds", async () => {
    vi.useFakeTimers(); const f = fixture(), wire = Promise.withResolvers(); await f.controller.openReview(turnOn); f.io.accept.mockReturnValueOnce(wire.promise); void f.controller.confirm();
    expect([f.controller.hasWork(), f.controller.retains()]).toEqual([true, true]);
    const leaving = f.controller.resolveDeparture(); await vi.advanceTimersByTimeAsync(5_001); expect(await leaving).toEqual(blocked("busy", page));
    const again = f.controller.resolveDeparture(); wire.resolve(reply()); expect(await again).toEqual(PROCEED);
  });
  it("an unknown outcome is asked about until it is left; coming back shows it", async () => {
    const f = fixture(); await f.unknown(); expect(await f.controller.resolveDeparture()).toEqual(blocked("unconfirmed", page));
    const calls = f.io.refreshCatalog.mock.calls.length; f.controller.leaveUnconfirmed();
    expect([await f.controller.resolveDeparture(), f.controller.hasWork(), f.controller.retains(), f.io.refreshCatalog.mock.calls.length, f.io.accept.mock.calls.length]).toEqual([PROCEED, false, true, calls, 1]);
    f.controller.open(); expect([f.controller.hasWork(), f.step()]).toMatchObject([true, saidLost]);
  });
  it("a reply that arrives in another session or vault is checked in its own", async () => {
    const f = fixture(), wire = Promise.withResolvers(); await f.opened(); f.io.accept.mockReturnValueOnce(wire.promise); void f.controller.confirm(); await flush();
    f.session.value = null; f.current.value = null; expect(f.step().name).toBe("sending"); wire.resolve(reply()); await flush();
    expect([f.step(), f.io.refreshCatalog.mock.calls.length, f.io.acknowledge.mock.calls.length]).toMatchObject([saidLost, 0, 0]);
    f.session.value = "s2"; f.current.value = list([plugin()]); expect(f.step().name).toBe("unknown"); await f.controller.check(); expect(f.said()[2]).toBe("The plugin is on.");
  });
  it("nothing changes after disposal", async () => {
    const f = fixture(), wire = Promise.withResolvers(); await f.opened(); f.io.accept.mockReturnValueOnce(wire.promise); void f.controller.confirm(); await flush(); f.controller.dispose(); const step = f.step(); wire.resolve(reply()); await flush();
    expect([f.step(), f.io.acknowledge.mock.calls]).toEqual([step, []]);
  });
});

describe("reading sources", () => {
  const sources = [{ id: "official", usable: true }, { id: "gone", usable: false }, { id: "homelab", usable: true }], now = list([], { sources });
  const offered = [{ id: "journal", version: "1.2.0", offer: { kind: "download" } }], from = source => ({ source, commit: `c-${source}`, plugins: offered });
  const ready = adapters => fixture({ catalog: now, browse: vi.fn(async source => from(source)), ...adapters });
  const asked = f => f.io.browse.mock.calls.map(([source]) => source), names = f => Object.fromEntries(Object.entries(f.lists()).map(([id, { name }]) => [id, name]));
  it("Browse reads each usable source, and nothing reads before", async () => {
    const f = ready(); expect([asked(f), f.controller.snapshot().browsing]).toEqual([[], false]);
    const held = Promise.withResolvers(); f.io.browse.mockReturnValueOnce(held.promise); const reading = f.controller.openBrowse();
    expect([f.controller.snapshot().browsing, names(f)]).toEqual([true, { official: "reading", homelab: "reading" }]);
    held.resolve(from("official")); await reading; expect([asked(f), names(f), f.lists().homelab.commit]).toEqual([["official", "homelab"], { official: "listed", homelab: "listed" }, "c-homelab"]);
  });
  it("one source fails alone, and Retry reads only that one", async () => {
    const f = ready(); f.io.browse.mockRejectedValueOnce(fails(422, { code: "refused", detail: "Too large.", source: "official" })); await f.controller.openBrowse();
    expect(f.lists()).toMatchObject({ official: { name: "failed", text: "Official can't be used: Too large." }, homelab: { name: "listed" } });
    await f.controller.retrySource("official"); expect([asked(f), names(f).official]).toEqual([["official", "homelab", "official"], "listed"]);
  });
  it.each([["no answer", lost()], ["a proxy's page", fails(502, "<html>")], ["a plain 500", fails(500, { detail: "x" })]])("%s never blames the source", async (_name, error) => {
    const f = ready(); f.io.browse.mockRejectedValueOnce(error); await f.controller.openBrowse(); expect(f.lists().official.text).toBe("globnotes can't be reached right now.");
  });
  it("a reply that can't be read is a failure; a sign-in goes to the app", async () => {
    const f = ready(); f.io.browse.mockResolvedValueOnce("<html>"); await f.controller.openBrowse(); expect(names(f).official).toBe("failed");
    f.io.browse.mockRejectedValueOnce(fails(401, { detail: "no" })); await f.controller.retrySource("homelab"); expect(names(f).homelab).toBe("listed");
  });
  it("a plugin that changed while the list was read has no offer from it; on a hidden page, what the vault had before counts", async () => {
    const f = ready(), later = { ...now, notAccepted: [{ id: "journal", source: "official", version: "1.1.0", fingerprint: "f1" }] }; f.server.list = later;
    await f.controller.retrySource("official"); expect(f.lists().official.entries.journal).toBeNull();
    await f.controller.retrySource("official"); expect(f.lists().official.entries.journal).toContain("1.1.0");
    const g = ready(), held = Promise.withResolvers(); g.io.browse.mockReturnValueOnce(held.promise); const reading = g.controller.retrySource("official"); g.current.value = null; held.resolve(from("official")); await reading;
    const before = g.lists().official.entries.journal; expect([before.includes("1.1.0"), typeof before]).toEqual([false, "string"]);
    g.current.value = later; expect(g.lists().official.entries.journal).toBe(before);
  });
  it("a newer read takes the place of one that still runs, whose late answer changes nothing", async () => {
    const f = ready(), held = Promise.withResolvers(); f.io.browse.mockReturnValueOnce(held.promise); const first = f.controller.retrySource("official"); await f.controller.retrySource("official");
    held.resolve({ commit: "old", plugins: [] }); await first; expect([f.io.browse.mock.calls[0][1].signal.aborted, f.lists().official.commit]).toEqual([true, "c-official"]);
  });
  it.each([
    ["Back", f => f.controller.closeBrowse()], ["closing Settings", f => f.controller.closed()], ["another page or vault", f => f.controller.resolveDeparture()], ["another session", f => { f.session.value = "s2"; }], ["lost access", f => { f.writable.value = false; }],
  ])("%s ends the reads; what was listed before stays", async (_name, leave) => {
    const f = ready(); await f.controller.retrySource("official"); const held = Promise.withResolvers(); f.io.browse.mockReturnValue(held.promise); const reading = f.controller.openBrowse(); await leave(f);
    expect([f.io.browse.mock.calls.slice(1).map(([, { signal }]) => signal.aborted), names(f)]).toEqual([[true, true], { official: "listed" }]);
    held.resolve(from("late")); await reading; expect([names(f), f.lists().official.commit]).toEqual([{ official: "listed" }, "c-official"]);
  });
  it("Check for updates runs once, and says when it is done", async () => {
    const f = ready(), checked = () => f.controller.snapshot().checked, checking = f.controller.checkForUpdates(); void f.controller.checkForUpdates(); expect([checked(), asked(f)]).toEqual(["running", ["official", "homelab"]]);
    await checking; expect([checked(), f.controller.snapshot().browsing]).toEqual(["done", false]);
    f.io.browse.mockReturnValue(new Promise(() => {})); void f.controller.checkForUpdates(); await f.controller.resolveDeparture(); expect([checked(), names(f)]).toEqual(["none", { official: "listed", homelab: "listed" }]);
  });
  it("a check whose source is read again meanwhile ends with that read", async () => {
    const f = ready(), [first, again] = [Promise.withResolvers(), Promise.withResolvers()], checked = () => f.controller.snapshot().checked;
    f.io.browse.mockReturnValueOnce(first.promise).mockResolvedValueOnce(from("homelab")).mockReturnValueOnce(again.promise);
    const checking = f.controller.checkForUpdates(); f.io.readReview.mockRejectedValueOnce(fails(409, { code: "unknown-commit", detail: "x", source: "official" })); await f.controller.openReview(download);
    first.resolve(from("late")); await flush(); expect([checked(), asked(f)]).toEqual(["running", ["official", "homelab", "official"]]);
    again.resolve(from("official")); await checking; expect([checked(), f.lists().official.commit]).toEqual(["done", "c-official"]);
    await f.controller.checkForUpdates(); expect(asked(f).length).toBe(5);
  });
  it("also if the newer read ends first; an older check never ends a newer one", async () => {
    const f = ready(), held = Promise.withResolvers(), checked = () => f.controller.snapshot().checked; f.io.browse.mockReturnValueOnce(held.promise);
    const checking = f.controller.checkForUpdates(); await f.controller.retrySource("official"); await flush(); expect(checked()).toBe("running");
    held.resolve(from("late")); await checking; expect([checked(), f.lists().official.commit]).toEqual(["done", "c-official"]);
    const [old, next] = [Promise.withResolvers(), Promise.withResolvers()]; f.io.browse.mockReturnValueOnce(old.promise); const first = f.controller.checkForUpdates(); await f.controller.resolveDeparture();
    f.io.browse.mockReturnValueOnce(next.promise); const second = f.controller.checkForUpdates(); old.resolve(from("late")); await first; expect(checked()).toBe("running");
    next.resolve(from("official")); await second; expect(checked()).toBe("done");
  });
  it.each([
    ["Back", f => f.controller.openBrowse(), { ...download, browsing: "official" }, f => f.controller.closeBrowse()],
    ["Browse", async () => {}, turnOn, f => f.controller.openBrowse()],
  ])("%s ends a review that still opens: no dialog on the other page", async (_name, before, target, leave) => {
    const f = ready(), held = Promise.withResolvers(); await before(f); const answer = await f.io.readReview(target, {}); f.io.readReview.mockReturnValueOnce(held.promise); const opening = f.controller.openReview(target); expect(f.step().name).toBe("opening");
    await leave(f); held.resolve(answer); await opening; expect([f.step().name, f.io.readReview.mock.calls.at(-1)[1].signal.aborted]).toEqual(["idle", true]);
  });
  it("what is said keeps the section it came from", async () => {
    const f = ready(); f.io.readReview.mockRejectedValueOnce(lost()); await f.controller.openReview({ ...download, browsing: "homelab" }); expect(f.notice().browsing).toBe("homelab");
    f.io.readReview.mockRejectedValueOnce(fails(409, { code: "unknown-commit", detail: "x", source: "official" })); f.io.browse.mockRejectedValueOnce(lost());
    await f.controller.openReview({ ...download, browsing: "official" }); await flush(); expect([f.said()[2], f.notice().browsing]).toEqual(["globnotes can't be reached right now.", "official"]);
  });
  it("sources can be read while an outcome is unknown, but not without the right to change plugins", async () => {
    const f = fixture({ catalog: { ...waiting, sources } }); await f.unknown(); await f.controller.openBrowse(); expect([asked(f).length, f.step().name]).toEqual([2, "unknown"]);
    const g = ready(); g.writable.value = false; await g.controller.openBrowse(); await g.controller.checkForUpdates(); await g.controller.retrySource("official"); expect([asked(g), g.controller.snapshot().browsing]).toEqual([[], false]);
  });
  const fromBrowse = { ...download, browsing: "official" }, fresh = review({ fingerprint: null, expected: null }), nowStored = { version: "1.1.0", fingerprint: "f1", state: "ready", accepted: false };
  async function inBrowse(catalog = list([], { sources })) { const f = fixture({ catalog }); f.io.readReview.mockResolvedValue(fresh); await f.controller.openBrowse(); return f; }
  it("going back ends the text that sends to Plugins", async () => {
    const f = await inBrowse(); f.io.install.mockResolvedValueOnce(nowStored); await f.controller.openReview(fromBrowse); await f.controller.confirm();
    expect(f.said()).toEqual(["journal", "status", "Version 1.1.0 is installed. Turn it on in Plugins to use it in this vault."]);
    f.controller.closeBrowse(); expect(f.notice()).toBeNull();
  });
  it("going back keeps a failure, and that an update is used", async () => {
    const f = await inBrowse(); f.io.readReview.mockRejectedValueOnce(lost()); await f.controller.openReview(fromBrowse); const failure = f.notice();
    f.controller.closeBrowse(); expect([f.notice() === failure, failure.tone]).toEqual([true, "alert"]);
    const g = await inBrowse(list([plugin({ version: "1.0.0" })], { sources })); g.io.readReview.mockResolvedValue(review({ fingerprint: null, runs: "1.0.0", enabled: true, accepted: "f0", connections: [] })); g.io.install.mockResolvedValueOnce({ ...nowStored, ...reply() });
    await g.controller.openReview(fromBrowse); await g.controller.confirm(); g.controller.closeBrowse(); expect(g.said()).toEqual(["journal", "status", "This vault uses 1.1.0 now."]);
  });
  it("going back keeps an unknown outcome, and its answer is for the page on screen", async () => {
    const f = await inBrowse(); f.io.install.mockRejectedValue(lost()); f.server.list = false; await f.controller.openReview(fromBrowse); await f.controller.confirm(); await flush();
    f.controller.closeBrowse(); expect(f.step().name).toBe("unknown");
    f.server.list = { ...waiting, sources }; await f.controller.check(); expect(f.said()).toEqual(["journal", "status", "Version 1.1.0 is on this server now."]);
    // Not confirmed yet: that stays too, and the next list corrects it.
    const g = await inBrowse(); g.io.install.mockRejectedValueOnce(lost()); await g.controller.openReview(fromBrowse); await g.controller.confirm(); await flush(); g.controller.closeBrowse();
    expect(g.said()).toEqual(["journal", "alert", `This page can't confirm that version 1.1.0 was saved. ${later}`]);
    g.current.value = { ...waiting, sources }; expect(g.said()).toEqual(["journal", "status", "Version 1.1.0 is on this server now."]);
  });
  it("what was said ends when Settings closes; an unknown outcome and the lists stay", async () => {
    const f = ready(); f.io.readReview.mockRejectedValueOnce(lost()); await f.controller.openReview(turnOn); await f.controller.checkForUpdates(); expect(f.notice()).not.toBeNull();
    f.controller.closed(); expect([f.notice(), f.controller.snapshot().checked, names(f)]).toEqual([null, "none", { official: "listed", homelab: "listed" }]);
    const g = fixture(); await g.unknown(); g.controller.leaveUnconfirmed(); g.controller.closed(); expect(g.step().name).toBe("unknown");
    // A text that could still correct itself does not come back either.
    g.controller.open(); g.server.list = waiting; await g.controller.check(); g.controller.closed(); g.current.value = list([plugin()]); expect(g.notice()).toBeNull();
  });
});
