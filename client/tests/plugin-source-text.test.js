// SPDX-License-Identifier: LGPL-3.0-only
import { describe, expect, it } from "vitest";
import { permissionScopeKey } from "../pluginScopes.js";
import { allowedBy, decisions, presentOf, reviewKind, reviewRequest, reviewView, startingTicks } from "../pluginReviewText.js";
import { acceptedText, alreadyOff, alreadyUses, CHECK_AGAIN, checkedText, failureText, installedText, lastCheckText, lostText, NEEDS_RESTART, NEWER_DAMAGED, NOT_REACHED, replyText } from "../pluginSourceText.js";

const host = authority => ({ type: "host", authority }), all = { type: "all" };
const connection = (scope, now = "new", kinds = ["network"], more = {}) => ({ scope, kinds, now, ...more });
const facts = { browserCode: false, styles: false, serverCode: true, filesRead: [], filesWritten: [], blocks: [], hears: [], sync: false, keepsVersions: false };
const shown = { allowNetwork: true, network: [], imports: [] };
const review = (changes = {}) => ({ id: "excalidraw", name: "Excalidraw drawings", version: "1.3.0", author: "globnotes", description: "Draws.", source: "official", commit: "c1",
  fingerprint: "new", runs: "1.2.0", enabled: true, facts, more: [], connections: [], expected: "1.3.0", accepted: "old", shown, policy: { revision: 4, signature: "s" }, ...changes });
const plugin = (source = {}, changes = {}) => ({ id: "excalidraw", name: "Excalidraw drawings", enabled: true, origin: "source", permissions: { effectiveNetwork: [], effectiveImports: [] },
  source: { id: "official", version: "1.2.0", code: "ready", review: null, ...source }, ...changes });
const present = presentOf(plugin()), broken = code => presentOf(plugin({ code, version: code === "missing" ? null : "1.2.0" }));
const asked = (changes, more = {}) => { const one = review(changes); return { review: one, present, ticks: startingTicks(one), ...more }; };
const catalog = (plugins = [], changes = {}) => ({ storage: "ready", notAccepted: [], plugins, ...changes });
/** Returns what a page shows, after a look at its words: none of the implementation. */
function texts(value) {
  if (typeof value === "string") expect(value).not.toMatch(/commit|fingerprint|hook|\bID\b|policy|catalog/i);
  else if (value && typeof value === "object") for (const [key, one] of Object.entries(value)) if (!["key", "tone", "then"].includes(key)) texts(one);
  return value;
}

const KINDS = [
  ["install", { fingerprint: null, accepted: null, runs: null, enabled: false, expected: null }, "Install plugin", false, ["Cancel", "Install"], "Installing..."],
  ["update-download", { fingerprint: null }, "Review update", true, ["Keep 1.2.0", "Use 1.3.0"], "Updating..."],
  ["store-update", { fingerprint: null, enabled: false }, "Review update", false, ["Keep 1.2.0", "Install"], "Installing..."],
  ["turn-on", { accepted: null, runs: null, enabled: false }, "Turn on plugin", true, ["Cancel", "Turn on"], "Turning on..."],
  ["turn-on", { accepted: "new", runs: "1.3.0", enabled: false }, "Turn on plugin", true, ["Cancel", "Turn on"], "Turning on..."],
  ["update", {}, "Review update", true, ["Keep 1.2.0", "Use 1.3.0"], "Updating..."],
  ["update", { enabled: false }, "Review update", true, ["Keep 1.2.0", "Use 1.3.0"], "Updating..."],
];
describe("what a review is for", () => {
  it.each(KINDS)("%s %j", (kind, changes, title, hasTicks, buttons, busy) => {
    const connections = [connection(host("one.test"), "allowed"), connection(host("two.test"), "new", ["network", "imports"])];
    const one = review({ ...changes, connections }), ticks = startingTicks(one), view = texts(reviewView({ review: one, present, ticks }));
    expect([reviewKind(one), view.title, [view.cancel, view.confirm], view.busy]).toEqual([kind, title, buttons, busy]);
    expect(view.groups.flatMap(({ items }) => items).filter(({ tick }) => tick).map(({ tick }) => [tick.key, tick.on])).toEqual(hasTicks ? [["host:one.test", true], ["host:two.test", false]] : []);
    const allow = hasTicks ? { network: [host("one.test"), host("two.test")], imports: [host("two.test")] } : { network: [], imports: [] };
    const { route, body } = reviewRequest(one, hasTicks ? [...ticks, "host:two.test"] : []);
    expect([route, body]).toEqual(one.fingerprint === null
      ? ["install", { source: "official", commit: "c1", id: "excalidraw", expected: one.expected, accepted: kind === "update-download" ? "old" : null, allow, shown }]
      : ["accept", { id: "excalidraw", fingerprint: "new", revision: 4, signature: "s", allow, shown }]);
  });
  it.each([
    ["install", {}, { about: "Draws.", end: "The plugin is added to this server, but no vault uses it yet. To use it in this vault, turn it on after installing." }],
    ["install", { expected: "1.0.0" }, { about: "Draws.", end: "Version 1.3.0 is added to this server. To use it in this vault, turn it on after installing." }],
    ["update-download", {}, { about: "This vault uses 1.2.0.", end: "Version 1.3.0 is added to this server, and this vault changes to it. Other vaults decide for themselves." }],
    ["store-update", {}, { about: "", end: "The plugin is off in this vault and stays off. Version 1.3.0 is added to this server; you can change to it afterwards." }],
    ["turn-on", {}, { about: "Draws.", end: "This changes only this vault." }],
    ["update", {}, { about: "Version 1.3.0 is already on this server, for example because another vault updated. This vault still uses 1.2.0.", end: "This changes only this vault." }],
    ["update", { enabled: false }, { end: "This changes only this vault. The plugin is off now; this also turns it on." }],
  ])("says what happens: %s %j", (kind, changes, expected) => {
    const [, base] = KINDS.find(([name]) => name === kind);
    expect(texts(reviewView(asked({ ...base, ...changes })))).toMatchObject({ name: "Excalidraw drawings 1.3.0", origin: "By globnotes, from Official", ...expected });
  });
  it.each([
    ["missing", { fingerprint: null, runs: null }, "The version this vault used is missing on this server."],
    ["missing", { runs: null }, "The version this vault used is missing on this server."],
    ["damaged", {}, "The copy of 1.2.0 on this server is damaged."],
    ["damaged", { fingerprint: null, version: "1.2.0" }, "The copy of 1.2.0 on this server is damaged. This installs it again."],
    ["damaged", { fingerprint: null, version: "1.2.0", enabled: false }, "The copy of 1.2.0 on this server is damaged. This installs it again."],
  ])("a %s version: %j", (code, changes, about) => {
    const view = texts(reviewView(asked(changes, { present: broken(code) })));
    expect([view.about, view.cancel, view.groups.map(({ title }) => title)]).toEqual([about, "Cancel", ["What it can do"]]);
    if (changes.version && changes.enabled === false) expect(view.end).toBe("The plugin is off in this vault and stays off.");
  });
});

describe("connections", () => {
  const lines = value => texts(reviewView(value)).groups.flatMap(({ title, items }) => items.map(({ text, detail, tick }) => [title, text, tick ? [tick.on, tick.disabled] : null, detail]));
  const works = (network, imports = []) => presentOf(plugin({}, { permissions: { effectiveNetwork: network, effectiveImports: imports } }));
  const [added, same, gone] = ["New access in 1.3.0", "Same access as in 1.2.0", "No longer allowed"];
  it("groups them, and says what each tick does", () => {
    const both = ["network", "imports"];
    expect(lines(asked({ more: [{ kind: "network", scope: host("new.test") }], connections: [
      connection(host("new.test")), connection(host("now.test"), "allowed"), connection(host("part.test"), "blocked", both), connection(host("code.test"), "blocked", ["imports"]),
      connection(host("gone.test"), "allowed", ["network"], { after: "blocked-until-asked" })] }, { present: works([host("now.test"), host("part.test")]) }))).toEqual([
      [added, "Connect to new.test", [false, false], "If you leave it unticked, the connection stays blocked."],
      [same, "Connect to now.test", [true, false], "Allowed now. If you untick it, the connection is blocked."],
      [same, "Connect to part.test and run code from it", [false, false], "Partly allowed now. If you leave it unticked, the connection is blocked."],
      [same, "Run code from code.test", [false, false], "If you leave it unticked, the connection stays blocked."],
      [same, "Run on the server", null, undefined],
      [gone, "Connect to gone.test", null, "Blocked until the plugin asks again."],
    ]);
  });
  it.each([
    [["network"], "Connect to any address, also in your own network"],
    [["network", "imports"], "Connect to any address, also in your own network, and run code from it"],
    [["imports"], "Run code from any address, also in your own network"],
  ])("any address for %j", (kinds, text) => expect(lines(asked({ connections: [connection(all, "new", kinds)] }))[0][1]).toBe(text));
  it.each([
    ["install", "Blocked. You choose when you turn the plugin on."],
    ["store-update", "You choose when you change to 1.3.0."],
  ])("has no tick where nothing is accepted: %s", (kind, detail) => {
    const [, base] = KINDS.find(([name]) => name === kind), value = asked({ ...base, connections: [connection(host("one.test"), "allowed")] });
    expect([value.ticks, lines(value)[0].slice(2), allowedBy(value.review, ["host:one.test"])]).toEqual([[], [null, detail], { network: [], imports: [] }]);
  });
  it("keeps what the plugin asked for while it ran, with the same code", () => {
    const kept = { accepted: "new", runs: "1.3.0", enabled: false, connections: [connection(host("one.test"), "allowed", ["network"], { after: "kept" })] };
    expect(lines(asked(kept))[0][3]).toBe("Stays allowed.");
    expect(lines(asked({ ...kept, shown: { ...shown, allowNetwork: false } }))[0][3]).toBe("Allowed again if you allow any connection here.");
  });
  it("says when an earlier approval ends because it includes an unticked address", () => {
    const value = asked({ accepted: "new", runs: "1.3.0", enabled: false, connections: [connection(host("one.test:443"), "blocked"), connection(host("two.test"), "blocked", ["imports"]), connection(all, "blocked", ["network"], { after: "kept" })] });
    const kept = ticks => lines({ ...value, ticks })[2].slice(1);
    const text = "Connect to any address, also in your own network";
    // The server takes it away: it would allow what was left unticked. Code from two.test is not part of it.
    expect([kept([]), kept(["host:one.test:443"])]).toEqual([[text, null, "Will be blocked, because it includes one.test:443, which is not ticked."], [text, null, "Stays allowed."]]);
  });
  it("gives an earlier approval two lines if only one of its kinds ends", () => {
    const value = asked({ accepted: "new", runs: "1.3.0", enabled: false, connections: [connection(host("one.test:443"), "blocked"), connection(host("one.test"), "allowed", ["network", "imports"], { after: "kept" })] });
    const kept = ticks => lines({ ...value, ticks }).slice(1, -1).map(([, text, , detail]) => [text, detail]);
    expect(kept([])).toEqual([["Connect to one.test", "Will be blocked, because it includes one.test:443, which is not ticked."], ["Run code from one.test", "Stays allowed."]]);
    expect(kept(["host:one.test:443"])).toEqual([["Connect to one.test and run code from it", "Stays allowed."]]);
  });
  it("says what unticking does to an address that is partly included in another", () => {
    const one = host("one.test"), both = ["network", "imports"];
    const detail = (now, other) => lines({ ...asked({ connections: [connection(all, "new", [other]), connection(one, now, both)] }), ticks: ["all", ...now === "allowed" ? ["host:one.test"] : []] })[1][3];
    expect([detail("allowed", "network"), detail("blocked", "imports")]).toEqual(["Connecting is included in any address. If you untick it, running code from it is blocked.",
      "Running code is included in any address. If you leave it unticked, connecting to it is blocked."]);
    // Each kind is included in another address: nothing is left to decide.
    const split = asked({ connections: [connection(all, "new", ["network"]), connection(one, "new", ["imports"]), connection(host("one.test:443"), "new", both)] });
    expect([lines({ ...split, ticks: ["all", "host:one.test"] })[2].slice(2), allowedBy(split.review, ["all", "host:one.test"])]).toEqual([[[true, true], "Included in any address and one.test."], { network: [all], imports: [one] }]);
  });
  it("lists the approvals of a damaged copy that the same version replaces", () => {
    const value = { fingerprint: null, version: "1.2.0", connections: [connection(host("one.test"), "blocked")], shown: { allowNetwork: true, network: [host("one.test:8080"), host("two.test")], imports: [host("two.test")] } };
    const extra = ["What it can do", "Connect to two.test and run code from it", null];
    expect(lines(asked(value, { present: broken("damaged") })).slice(1, 2)).toEqual([[...extra, "Stays allowed."]]);
    expect(lines(asked({ ...value, enabled: false }, { present: broken("damaged") })).slice(0, 2).map(([, , , detail]) => detail)).toEqual(Array(2).fill("Your earlier choice for this connection stays."));
    expect(lines(asked({ ...value, version: "1.3.0" }, { present: broken("damaged") })).map(([, text]) => text)).toEqual(["Connect to one.test", "Run on the server"]);
  });
  it("asks nothing for a plugin without server code, and sends nothing", () => {
    const value = asked({ facts: { ...facts, serverCode: false, browserCode: true }, connections: [connection(host("one.test"), "allowed")] });
    expect([value.ticks, lines(value)[0].slice(2), reviewRequest(value.review, ["host:one.test"]).body.allow]).toEqual([[], [null, "Its browser code can connect to any address."], { network: [], imports: [] }]);
  });
  it("shows an address that a ticked one covers as included, and returns to its own tick", () => {
    const connections = [connection(all), connection(host("example.com")), connection(host("example.com:443")), connection(host("other.test"), "new", ["network", "imports"])];
    const ticksOf = ticks => lines({ review: review({ connections }), present, ticks }).slice(0, 4).map(([, , tick, detail]) => [...tick, detail]);
    const open = [false, false, "If you leave it unticked, the connection stays blocked."];
    const code = [false, false, "Connecting is included in any address. If you leave it unticked, running code from it is blocked."];
    expect(ticksOf(["host:example.com"])).toEqual([open, [true, false, open[2]], [true, true, "Included in example.com."], open]);
    // Code from an address is not included in a connection to any address.
    expect(ticksOf(["all", "host:example.com:443"])).toEqual([[true, false, open[2]], [true, true, "Included in any address."], [true, true, "Included in any address."], code]);
    expect(allowedBy(review({ connections }), ["all", "host:example.com:443"])).toEqual({ network: [all], imports: [] });
    expect(decisions(review({ connections }), ["host:example.com"]).unticked.map(({ scope }) => permissionScopeKey(scope))).toEqual(["all", "host:other.test"]);
  });
});

describe("failures", () => {
  const detail = "what is wrong";
  const table = [
    ["unreachable", "Official can't be reached right now.", "stay"],
    ["not-allowed", "Official is not set up on this server any more.", "end"], ["no-address", "Official is not set up on this server any more.", "end"],
    ["unknown-commit", "The list from Official was out of date and has been read again.", "list"],
    ["invalid", "Official can't be used: what is wrong.", "end"], ["refused", "This plugin can't be installed: what is wrong.", "end"], ["needs-newer-app", "This plugin needs a newer globnotes.", "end"],
    ...["plugin_version_changed", "stored_conflict", "plugin_version_not_newer", "plugin_version_missing"].map(code => [code, "The versions of this plugin were changed meanwhile.", "again"]),
    ["plugin_policy_conflict", "Plugins in this vault were changed meanwhile.", "again"],
    ...["plugin_connections_changed", "permission_revision_conflict"].map(code => [code, "This plugin's connections were changed meanwhile.", "again"]),
    ["plugin_turned_off", "The plugin was turned off meanwhile.", "again"],
    ["plugin_source_mismatch", "It was installed from another source.", "end"], ["plugin_folder_exists", "A folder on the server replaces it.", "end"], ["plugin_built_in", "It comes with globnotes.", "end"],
    ["plugin_version_damaged", "The copy on this server is damaged. Check for updates to install it again.", "end"],
    ["plugin_version_differs", "Official changed this version without a new number, so it can't be installed.", "end"], ["invalid_plugin_package", "The plugin's files are not valid: what is wrong.", "end"],
    ["invalid_plugin_settings_environment", "The server configuration has a setting that this version does not accept: what is wrong.", "end"],
    ["recovery-required", NEEDS_RESTART, "end"], ["plugin_not_accepted", "what is wrong.", "end"], ["something_new", "what is wrong.", "end"], ["toString", "what is wrong.", "end"],
  ];
  it.each(table)("%s", (code, text, then) => expect(texts(failureText({ code, detail, source: "official" }))).toEqual({ text, then }));
  it("names the file, or the whole source", () => {
    expect(texts(failureText({ code: "invalid", detail: "No name.", file: "excalidraw/manifest.json", source: "official" })).text).toBe("There is a mistake in excalidraw/manifest.json at Official: No name.");
    expect(texts(failureText({ code: "refused", detail: "Too large.", source: "my-lab" }, { wholeSource: true })).text).toBe("My-lab can't be used: Too large.");
  });
});

describe("the last check that the server made by itself", () => {
  const local = "12/30/2026, 6:30:00 PM", said = failure => texts(lastCheckText("official", { when: local, failure }));
  it("says when it was", () => expect(said(null)).toBe(`Official: the last automatic check started on ${local}.`));
  it.each([
    ["unreachable", "Official can't be reached right now."],
    ...["not-allowed", "no-address"].map(code => [code, "Official is not set up on this server any more."]),
    ["unknown-commit", "Official was changed during the check."],
    ["invalid", "There is a mistake in a file at Official."],
    ["refused", "Official has files that can't be used, for example because they are too large."],
    ["needs-newer-app", "A new version needs a newer globnotes."],
    ...["plugin_version_changed", "plugin_version_not_newer", "stored_conflict"].map(code => [code, "The versions of a plugin were changed meanwhile."]),
    ["plugin_source_mismatch", "A plugin was installed from another source."], ["plugin_folder_exists", "A folder on the server replaces a plugin."], ["plugin_built_in", "A plugin comes with globnotes."],
    ["plugin_version_differs", "Official changed a version without a new number, so it can't be installed."],
    ["invalid_plugin_package", "The files of a new version are not valid."],
    ["recovery-required", "It could not be confirmed that a new version was saved."],
    ["check-failed", "There was an error on this server. Its log says more."],
    // The record keeps no detail, so the log is where to look.
    ["something_new", "The server's log says more."], ["toString", "The server's log says more."],
  ])("%s", (code, reason) => expect(said(code)).toBe(`Official: the check on ${local} failed. ${reason} The next one is a day later.`));
  it("does not claim a check that was not made", () =>
    expect(said("postponed")).toBe(`Official: not checked on ${local}, because the saved time of the last check could not be used. The next check is a day later.`));
});

describe("replies that are not errors", () => {
  const connections = [connection(host("one.test")), connection(host("two.test"), "allowed"), connection(host("three.test"))];
  const reply = (network, changes = {}) => ({ accepted: true, allowed: { network: network.map(host), imports: [] }, dropped: { network: [], imports: [] }, ...changes });
  const turnOn = { accepted: null, runs: null, enabled: false }, download = { fingerprint: null };
  const said = (changes, answer, more) => texts(replyText({ ...asked({ connections, ...changes }), ticks: ["host:one.test"], ...more }, answer));
  const status = text => ({ text, tone: "status" }), alert = text => ({ text, tone: "alert" });
  it("accepted", () => {
    expect(said({}, reply(["one.test"]))).toEqual(status("This vault uses 1.3.0 now."));
    expect(said(turnOn, reply(["one.test"]))).toEqual(status("The plugin is on."));
    // A code alone is no difference.
    expect(said(turnOn, reply(["one.test"], { code: "plugin_connections_changed", detail: "x" }))).toEqual(status("The plugin is on."));
  });
  it("accepted, with other connections than the ticks", () => {
    expect(said({}, reply(["two.test"], { code: "plugin_connections_changed" }))).toEqual(status("This vault uses 1.3.0 now. Still blocked: one.test. Open this plugin's row to allow it. Still allowed: two.test. Open this plugin's row to block it."));
    expect(said({}, reply(["two.test", "three.test"])).text).toContain("Still allowed: two.test, three.test. Open this plugin's row to block them.");
    // One kind of two is not what the tick stands for.
    expect(said({ connections: [connection(host("one.test"), "new", ["network", "imports"])] }, reply(["one.test"])).text).toContain("Still blocked: one.test.");
    // What a ticked address covers was not left blocked.
    expect(acceptedText({ review: review({ connections: [connection(all), connection(host("one.test"))] }), ticks: ["all"] }, { allowed: { network: [all], imports: [] } }).text).toBe("This vault uses 1.3.0 now.");
  });
  it("accepted, but approving failed: the reply recorded in tests/plugin_source_routes_test.ts", () => {
    const recorded = { accepted: true, allowed: { network: [], imports: [] }, dropped: { network: [], imports: [] }, shown: { allowNetwork: false, network: [], imports: [] },
      code: "permission_update_failed", detail: "The plugin's connections could not be saved.", policy: { revision: 1, signature: "s" } };
    expect(said({ ...turnOn, connections: [connection(host("one.test"))] }, recorded)).toEqual(status("The plugin is on. Still blocked: one.test. Open this plugin's row to allow it."));
  });
  it("names what ended that the review did not show", () => {
    expect(said({}, reply(["one.test"], { dropped: { network: [host("two.test"), host("fonts.example.org")], imports: [all] } })).text).toBe("This vault uses 1.3.0 now. Now blocked: fonts.example.org, any address.");
  });
  it("only stored", () => {
    const stored = { version: "1.3.0", fingerprint: "f", state: "ready", accepted: false };
    expect(said({ ...download, ...turnOn }, stored)).toEqual(status("Version 1.3.0 is on this server now."));
    expect(said({ ...download, ...turnOn }, stored, { browsing: true })).toEqual({ ...status("Version 1.3.0 is installed. Turn it on in Plugins to use it in this vault."), inBrowse: true });
    expect(said(download, { ...stored, code: "plugin_not_accepted", detail: "It did not work." })).toEqual(alert("Version 1.3.0 is on this server now, but this vault still uses 1.2.0. It did not work."));
    expect(said(download, { ...stored, code: "plugin_version_damaged", detail: "x" }, { present: broken("damaged") })).toEqual(alert("Version 1.3.0 is on this server now, but this vault does not use it. The copy on this server is damaged. Check for updates to install it again."));
    expect(said(download, { ...stored, code: "plugin_turned_off", detail: "x" }).again).toBe("The plugin was turned off meanwhile.");
    expect(said(download, { ...stored, state: "recovery-required" })).toEqual(alert(NEEDS_RESTART));
  });
  it("accepted by this request, but changed again", () => expect(said({}, reply([], { accepted: false }))).toEqual(alert("This vault was changed again meanwhile. This is how it is now.")));
});

describe("the plugin list after a lost connection", () => {
  const later = " If the server was still saving, this changes by itself.";
  const on = (changes = {}, more = {}) => plugin({ version: "1.3.0", ...changes }, more), list = (...args) => catalog(...args);
  const wait = [{ id: "excalidraw", version: "1.3.0" }], confirm = `This page can't confirm that version 1.3.0 was saved.${later}`;
  const turnOn = { accepted: null, runs: null, enabled: false }, install = { ...turnOn, fingerprint: null }, download = { fingerprint: null }, off = { fingerprint: null, enabled: false };
  const unused = `Version 1.3.0 is on this server now, but this vault does not use it.${later}`, here = "Version 1.3.0 is on this server now.";
  it.each([
    ["turn on: done", turnOn, list([on()]), "The plugin is on.", false],
    ["turn on: not done", turnOn, list([], { notAccepted: wait }), `The plugin is not on.${later}`, true],
    ["turn on: turned off again", turnOn, list([on({}, { enabled: false })]), `The plugin is not on.${later}`, true],
    ["turn on: gone", turnOn, list(), confirm, true],
    ["turn on: another version waits", turnOn, list([], { notAccepted: [{ id: "excalidraw", version: "1.4.0" }] }), confirm, true],
    ["update: done", {}, list([on()]), "This vault uses 1.3.0 now.", false],
    ["update: not done", {}, list([plugin({ review: { version: "1.3.0", fingerprint: "new" } })]), unused, true],
    ["update from the source: done", download, list([on()]), "This vault uses 1.3.0 now.", false],
    ["update from the source: only stored", download, list([plugin({ review: { version: "1.3.0" } })]), unused, true],
    ["update from the source: nothing", download, list([plugin()]), confirm, true],
    ["install: done", install, list([], { notAccepted: wait }), here, false],
    ["install: nothing", install, list(), confirm, true],
    ["update while off: done", off, list([plugin({ review: { version: "1.3.0" } }, { enabled: false })]), here, false],
    ["update while off: nothing", off, list([plugin({}, { enabled: false })]), confirm, true],
    ["repair: done", { ...download, version: "1.2.0" }, list([plugin()]), "This vault uses 1.2.0 now.", false],
    ["repair: nothing", { ...download, version: "1.2.0" }, list([plugin({ code: "damaged" })]), confirm.replace("1.3.0", "1.2.0"), true],
    ["repair while off: done", { ...off, version: "1.2.0" }, list([plugin({}, { enabled: false })]), here.replace("1.3.0", "1.2.0"), false],
    ["a folder hides it", {}, list([on({ code: "hidden" }, { origin: "folder" })]), confirm, true],
    ["restart needed", {}, list([on()], { storage: "needs-restart" }), NEEDS_RESTART, false],
  ])("%s", (_name, changes, current, text, provisional) => {
    const result = texts(checkedText(asked(changes), current));
    expect([result.text, !!result.provisional]).toEqual([text, provisional]);
  });
  it("names connections that differ from the ticks", () => {
    const value = { ...asked({ ...turnOn, connections: [connection(host("one.test")), connection(host("two.test"))] }), ticks: ["host:one.test"] };
    const current = list([on({}, { permissions: { effectiveNetwork: [host("two.test")], effectiveImports: [] } })]);
    expect(checkedText(value, current).text).toBe("The plugin is on. Still blocked: one.test. Open this plugin's row to allow it. Still allowed: two.test. Open this plugin's row to block it.");
  });
});

it("the other texts use no words of the implementation", () => {
  texts([alreadyUses("1.3.0"), alreadyOff("1.3.0"), installedText("1.3.0"), lostText("Book highlights"), NOT_REACHED, CHECK_AGAIN, NEWER_DAMAGED]);
});
