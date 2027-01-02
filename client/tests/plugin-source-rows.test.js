// SPDX-License-Identifier: LGPL-3.0-only
import { describe, expect, it } from "vitest";
import { browseSections, entryOf, pluginGroups, sourceRow, sourcesSummary, stepAtRow, waitingRow } from "../pluginSourceRows.js";
import { lastCheckText, NEEDS_RESTART } from "../pluginSourceText.js";

const sources = [{ id: "official", usable: true }, { id: "homelab", usable: false }, { id: "attic", usable: true }];
const catalog = (changes = {}) => ({ storage: "ready", sources, plugins: [], notAccepted: [], ...changes });
const plugin = (source, changes = {}) => ({ id: "draw", name: "Drawings", origin: "source", enabled: true, status: "ready",
  source: { id: "official", version: "1.2.0", code: "ready", review: null, ...source }, ...changes });
const newer = { version: "1.3.0", fingerprint: "f3" }, can = { canOffer: true }, cannot = { canOffer: false };
const button = { label: "Review update", name: "Review update of Drawings", target: { id: "draw", name: "Drawings", version: "1.3.0", fingerprint: "f3" } };
const row = (one, options = can, list = catalog()) => sourceRow(one, list, options);

describe("groups", () => {
  const rows = [{ id: "b", name: "Backup", group: "built-in" }, { id: "z", name: "Zettel", group: "source" }, { id: "f", name: "Folder", group: "folder" }, { id: "a", name: "apple", group: "source" }, { id: "c", name: "Alinks", group: "built-in" }];
  const shown = groups => groups.map(({ title, rows }) => [title, rows.map(({ id }) => id)]);
  it("from sources by name, the others in their order", () => {
    expect(shown(pluginGroups(rows))).toEqual([["Installed from sources", ["a", "z"]], ["Placed on the server", ["f"]], ["Built in", ["b", "c"]]]);
  });
  it("one group has no heading", () => expect(shown(pluginGroups(rows.filter(({ group }) => group === "built-in")))).toEqual([[undefined, ["b", "c"]]]));
});

describe("the row of a plugin", () => {
  it("1: stored, not used here", () => {
    const item = { id: "journal", name: "Daily journal", source: "official", version: "1.1.0", fingerprint: "f1" };
    const turnOn = { label: "Turn on", name: "Turn on Daily journal", target: { id: "journal", name: "Daily journal", version: "1.1.0", fingerprint: "f1" } };
    const expected = { group: "source", sourceLine: "Version 1.1.0 from Official", failure: null, notes: [], offer: { text: "Installed, but not used in this vault yet.", turnOn, update: null } };
    expect([waitingRow(item, can), waitingRow(item, cannot).offer.turnOn]).toEqual([expected, null]);
  });
  it("2: used", () => expect(row(plugin())).toEqual({ group: "source", sourceLine: "Version 1.2.0 from Official", failure: null, notes: [], offer: null }));
  it("3: an update is on the server", () => {
    const offer = { text: "Version 1.3.0 is available. This vault keeps 1.2.0 until you accept the update.", turnOn: null, update: button };
    expect([row(plugin({ review: newer })).offer, row(plugin({ review: newer }), cannot).offer]).toEqual([offer, { ...offer, update: null }]);
  });
  it.each([
    ["missing", { id: null, version: null }, ""], ["damaged", {}, "Version 1.2.0 from Official"],
  ])("4: %s", (code, source, sourceLine) => {
    const diagnostics = [{ detail: "what is wrong" }], failure = "Failed: what is wrong";
    const offer = { text: "Version 1.3.0 can replace it.", turnOn: null, update: button };
    expect(row(plugin({ code, ...source, review: newer }, { status: "failed", diagnostics }))).toEqual({ group: "source", sourceLine, failure, notes: [], offer });
    expect(row(plugin({ code, ...source }, { status: "disabled", enabled: false, diagnostics }))).toMatchObject({ failure, offer: null });
  });
  it.each([["official", "A folder on the server replaces the version from Official."], [null, "A folder on the server replaces the installed version."]])("5: a folder hides the version from %s", (id, note) => {
    expect(row(plugin({ id, code: "hidden", review: newer }, { origin: "folder" }))).toEqual({ group: "folder", sourceLine: "", failure: null, notes: [note], offer: null });
  });
  it.each([["homelab"], ["elsewhere"]])("6: its source %s can't be used any more", id => {
    expect(row(plugin({ id })).notes).toEqual([`${id[0].toUpperCase()}${id.slice(1)} is not set up on this server any more, so there are no updates.`]);
  });
  it.each([["built-in", "built-in"], ["folder", "folder"], [undefined, "built-in"]])("without a source: origin %s", (origin, group) => {
    expect(row({ id: "x", name: "X", origin, status: "ready" })).toEqual({ group, sourceLine: "", failure: null, notes: [], offer: null });
  });
});

describe("plugin sources", () => {
  it.each([
    [[sources[0]], true, "Official. Set by the server configuration."],
    [sources, true, "Official and Attic. Set by the server configuration."],
    [[...sources, { id: "lab", usable: true }], true, "Official, Attic and Lab. Set by the server configuration."],
    [[sources[1]], false, "No source is set up on this server yet, so there are no other plugins to browse. Sources are added in the server configuration."],
  ])("%j", (list, usable, text) => expect(sourcesSummary(catalog({ sources: list }))).toEqual({ usable, text, restart: "", checking: false, result: "", failures: [], checks: [] }));
  it("7: the server needs a restart", () => expect(sourcesSummary(catalog({ storage: "needs-restart" })).restart).toBe(NEEDS_RESTART));
  it("one line for each source that was checked, or should have been, in local time", () => {
    const at = "2026-12-31T02:30:00.000Z", when = new Date(at).toLocaleString(), checked = (id, lastCheck) => ({ id, usable: true, lastCheck });
    const list = [checked("official", { at, failure: null }), { id: "attic", usable: true }, checked("lab", null), checked("homelab", { at, failure: "unreachable" })];
    expect(sourcesSummary(catalog({ sources: list })).checks).toEqual([
      { id: "official", text: lastCheckText("official", { when, failure: null }) }, { id: "homelab", text: lastCheckText("homelab", { when, failure: "unreachable" }) }]);
  });
  it("says nothing while the list is not read", () => expect([sourcesSummary(null), sourcesSummary({ plugins: [] })]).toEqual([null, null]));
});

// What a source listed, read while the vault's list was `seen`.
const listed = (id, offer, changes = {}) => ({ id, name: `The ${id}`, version: "1.3.0", author: "Tomas", description: "It draws.", offer, ...changes });
const list = (seen, ...plugins) => ({ name: "listed", commit: "c1", plugins, entries: Object.fromEntries(plugins.map(({ id }) => [id, entryOf(id, seen)])) });
const download = { kind: "download" }, stored = { kind: "stored", version: "1.3.0", fingerprint: "f3" }, none = reason => ({ kind: "none", reason });
const atSource = { id: "draw", name: "Drawings", version: "1.3.0", source: "official", commit: "c1" };

describe("an update from a list", () => {
  const offered = (one, now, lists, options = can) => sourceRow(one, now, { ...options, lists }).offer;
  const text = "Version 1.3.0 is available. This vault keeps 1.2.0 until you accept the update.";
  it.each([["download", download, atSource], ["stored", stored, button.target]])("%s", (_kind, offer, target) => {
    const one = plugin(), now = catalog({ plugins: [one] }), lists = { official: list(now, listed("draw", offer)) };
    expect([offered(one, now, lists), offered(one, now, lists, cannot).update]).toEqual([{ text, turnOn: null, update: { ...button, target } }, null]);
    // Also while the source is read again; not after it failed.
    expect([offered(one, now, { official: { name: "reading", last: lists.official } })?.text, offered(one, now, { official: { name: "failed", text: "x" } })]).toEqual([text, null]);
  });
  it.each([["current", { kind: "current" }], ["none", none("needs-newer-app")]])("no offer: %s", (_name, offer) => {
    const one = plugin(), now = catalog({ plugins: [one] }); expect(offered(one, now, { official: list(now, listed("draw", offer)) })).toBeNull();
  });
  it("counts only while the plugin is as it was when the list was read", () => {
    const old = plugin(), lists = { official: list(catalog({ plugins: [old] }), listed("draw", download)) };
    for (const source of [{ version: "1.3.0" }, { commit: "other" }, { code: "damaged" }]) { const one = plugin(source); expect(offered(one, catalog({ plugins: [one] }), lists)).toBeNull(); }
    const reviewed = plugin({ review: { version: "1.2.5", fingerprint: "f25" } }); expect(offered(reviewed, catalog({ plugins: [reviewed] }), lists).update.target).toEqual({ id: "draw", name: "Drawings", version: "1.2.5", fingerprint: "f25" });
    // On and off is no change of the version.
    const off = { ...old, enabled: false, status: "disabled" }; expect(offered(off, catalog({ plugins: [off] }), lists).update.target).toEqual(atSource);
    // A list whose plugins could not be compared with anything offers nothing.
    expect(offered(old, catalog({ plugins: [old] }), { official: list(null, listed("draw", download)) })).toBeNull();
  });
  it("of a broken version; from two sources Browse has to ask", () => {
    const one = plugin({ id: null, version: null, code: "missing" }), now = catalog({ plugins: [one] }), from = list(now, listed("draw", download));
    expect(offered(one, now, { official: from })).toMatchObject({ text: "Version 1.3.0 can replace it.", update: { target: atSource } });
    expect(offered(one, now, { official: from, attic: from })).toEqual({ text: "It can be installed again from Browse.", turnOn: null, update: null });
    // Unless a version is on this server: that one needs no choice.
    const two = plugin({ review: newer }), then = catalog({ plugins: [two] }), both = list(then, listed("draw", download)); expect(offered(two, then, { official: both, attic: both }).update).toEqual(button);
    // A source that can't be used any more offers nothing.
    expect(offered(one, now, { homelab: from })).toBeNull();
  });
});

describe("after Check for updates", () => {
  const two = catalog({ plugins: [plugin(), plugin({ version: "0.9.0" }, { id: "cards", name: "Cards" }), { id: "mark", name: "Mark", origin: "built-in" }] });
  const result = (lists, checked = "done", now = two) => { const { checking, result, failures } = sourcesSummary(now, { lists, checked }); return [checking, result, failures]; };
  const both = list(two, listed("draw", download), listed("cards", stored), listed("book", download)), nothing = list(two, listed("book", download));
  const failed = { name: "failed", text: "Attic can't be reached right now." }, line = { id: "attic", text: failed.text };
  it.each([
    ["before", {}, "none", [false, "", []]],
    ["while it runs", {}, "running", [true, "Looking for updates...", []]],
    ["two", { official: both }, "done", [false, "2 updates found.", []]],
    ["one", { official: list(two, listed("draw", download)) }, "done", [false, "1 update found.", []]],
    ["none, and plugins this vault has not do not count", { official: nothing, attic: nothing }, "done", [false, "No updates found.", []]],
    ["one source failed", { official: nothing, attic: failed }, "done", [false, "No updates found.", [line]]],
    ["every source failed", { official: { name: "failed", text: "x" }, attic: failed }, "done", [false, "", [{ id: "official", text: "x" }, line]]],
  ])("%s", (_name, lists, checked, expected) => expect(result(lists, checked)).toEqual(expected));
  it("counts an update that was on the server already", () => expect(result({ official: list(catalog({ plugins: [plugin({ review: newer })] })) }, "done", catalog({ plugins: [plugin({ review: newer })] }))[1]).toBe("1 update found."));
});

describe("Browse", () => {
  const idle = { step: { name: "idle" }, notice: null }, only = [sources[0]];
  const sections = (now, lists, options = {}) => browseSections({ catalog: now, lists, canOffer: true, appVersion: "3.1.3", ...idle, ...options });
  const shown = (now, lists, options) => { const [{ rows: [{ note, problem, status, action }] }] = sections(now, lists, options); return [action && [action.name, action.target], note || problem || status]; };
  const base = catalog({ sources: only }), target = { id: "draw", name: "The draw", version: "1.3.0", source: "official", commit: "c1", browsing: "official" }, fingerprint = { id: "draw", name: "The draw", version: "1.3.0", fingerprint: "f3", browsing: "official" };
  const has = (source, changes) => catalog({ sources: only, plugins: [plugin(source, changes)] }), waits = catalog({ sources: only, notAccepted: [{ id: "draw", source: "official", version: "1.3.0", fingerprint: "f3" }] });
  const install = ["Install The draw", target], update = one => ["Review update of The draw", one];
  const newerApp = listed("draw", none("needs-newer-app"), { minAppVersion: "3.2.0" });
  it.each([
    ["1: not in this vault", base, listed("draw", download), install, ""],
    ["1: an older version waits", catalog({ sources: only, notAccepted: [{ id: "draw", source: "official", version: "1.0.0", fingerprint: "f0" }] }), listed("draw", download), install, ""],
    ["2: an update at the source", has(), listed("draw", download), update(target), "This vault uses 1.2.0."],
    ["2: an update on this server", has({ review: newer }), listed("draw", stored), update(fingerprint), "This vault uses 1.2.0."],
    ["2: missing", has({ id: null, version: null, code: "missing" }), listed("draw", download), update(target), "The version this vault used is missing on this server."],
    ["2: damaged", has({ code: "damaged" }), listed("draw", download), update(target), "The copy of 1.2.0 on this server is damaged."],
    ["3: stored", waits, listed("draw", stored), null, "Installed"],
    ["3: current", has({ version: "1.3.0" }), listed("draw", { kind: "current" }), null, "Installed"],
    ["4: needs a newer globnotes", base, newerApp, null, "Needs globnotes 3.2.0 or later. This server runs 3.1.3."],
    ["5: a folder", has({ code: "hidden" }, { origin: "folder" }), listed("draw", none("operator-folder")), null, "A folder on the server replaces this plugin."],
    ["6: built in", catalog({ sources: only, plugins: [{ id: "draw", origin: "built-in" }] }), listed("draw", none("built-in")), null, "Comes with globnotes."],
    ["7: another source", has({ id: "homelab" }), listed("draw", none("other-source")), null, "Already installed from another source."],
  ])("%s", (_name, now, one, action, text) => {
    const lists = { official: list(now, one) }; expect(shown(now, lists)).toEqual([action, text]);
    expect(shown(now, lists, { canOffer: false })).toEqual([null, text]);
  });
  it.each([
    ["this page installed it", base, listed("draw", download), waits, null, "Installed"],
    ["another Admin updated this vault", has(), listed("draw", download), has({ version: "1.3.0" }), null, "Installed"],
    ["another vault brought the update", has(), listed("draw", download), has({ review: newer }), update(fingerprint), "This vault uses 1.2.0."],
    ["a folder was placed", base, listed("draw", download), has({ code: "hidden" }, { origin: "folder" }), null, "A folder on the server replaces this plugin."],
    ["an app update brought it", base, listed("draw", download), catalog({ sources: only, plugins: [{ id: "draw", origin: "built-in" }] }), null, "Comes with globnotes."],
    ["it came from another source", base, listed("draw", download), catalog({ sources: only, notAccepted: [{ id: "draw", source: "homelab", version: "1", fingerprint: "h" }] }), null, "Already installed from another source."],
    ["it broke", has(), listed("draw", { kind: "current" }), has({ code: "damaged" }), null, "The copy of 1.2.0 on this server is damaged."],
    ["it is gone", waits, listed("draw", stored), base, install, ""],
    ["it is gone, and still needs a newer globnotes", waits, newerApp, base, null, "Needs globnotes 3.2.0 or later. This server runs 3.1.3."],
  ])("after the list was read, %s", (_name, seen, one, now, action, text) => expect(shown(now, { official: list(seen, one) })).toEqual([action, text]));
  it("names the version its review opens, and the installed one", () => {
    const line = (now, offer) => sections(now, { official: list(base, listed("draw", offer)) })[0].rows[0].line;
    expect([has({ review: { version: "1.4.0", fingerprint: "f4" } }), has({ version: "1.4.0" }), base].map(now => line(now, download))).toEqual(["Version 1.4.0 by Tomas", "Version 1.4.0 by Tomas", "Version 1.3.0 by Tomas"]);
    // The source went back to an older version than this vault runs.
    const newest = has({ version: "1.5.0" }); expect(sections(newest, { official: list(newest, listed("draw", { kind: "current" })) })[0].rows[0]).toMatchObject({ line: "Version 1.5.0 by Tomas", status: "Installed" });
  });
  it("two sources with the same plugin: what was said is only in the section it came from", () => {
    const now = catalog(), from = list(now, listed("draw", download)), lists = { official: from, attic: from }, about = { id: "draw", name: "Drawings" };
    const where = step => sections(now, lists, step).map(({ rows: [row] }) => !!(row.notice || row.opening || row.unknown));
    const steps = browsing => [{ notice: { ...about, browsing, text: "x" } }, { step: { name: "opening", target: { ...about, browsing }, asked: null } }, { step: { name: "unknown", target: { ...about, browsing }, checking: false } }];
    for (const [browsing, expected] of [["official", [true, false]], ["attic", [false, true]], [undefined, [true, false]]]) expect(steps(browsing).map(where)).toEqual([expected, expected, expected]);
    // Its source is read again: not in another section meanwhile.
    expect(sections(now, { official: { name: "reading", last: from }, attic: from }, steps("official")[0]).flatMap(({ rows }) => rows.map(row => row.notice))).toEqual([null]);
  });
  it("8, 9, 10: a source that is read, failed or empty, in the order of the configuration; one not read yet is left out", () => {
    const names = [{ id: "a", usable: true }, { id: "b", usable: true }, { id: "c", usable: true }, { id: "d", usable: true }, { id: "e", usable: false }], now = catalog({ sources: names });
    const view = sections(now, { c: list(now), b: { name: "failed", text: "B can't be reached right now." }, a: { name: "reading", last: list(now, listed("draw", download)) }, e: list(now) });
    expect(view.map(({ name, status, failure, rows, retryName }) => [name, status, failure, rows.length, retryName])).toEqual([["A", "Looking in A...", "", 0, "Retry A"], ["B", "", "B can't be reached right now.", 0, "Retry B"], ["C", "C has no plugins yet.", "", 0, "Retry C"]]);
    expect(sections(null, {})).toEqual([]);
  });
  it("says who made it, and what the step in hand says", () => {
    const lists = { official: list(base, listed("draw", download)) }, at = step => sections(base, lists, step)[0].rows[0], about = { id: "draw", name: "Drawings" };
    expect(at({})).toMatchObject({ name: "The draw", line: "Version 1.3.0 by Tomas", description: "It draws.", opening: false, unknown: null, notice: null });
    expect(at({ step: { name: "opening", target: about, asked: null } }).opening).toBe(true);
    const notice = { id: "draw", text: "Done.", tone: "status" }; expect(at({ notice }).notice).toBe(notice);
    const lost = { name: "unknown", target: about, checking: false }; expect(at({ step: lost, canOffer: false })).toMatchObject({ action: null, status: "", unknown: { checking: false } });
    expect(stepAtRow("other", { step: lost, notice })).toEqual({ opening: false, unknown: null, notice: null });
  });
});

it("no text of these rows uses words of the implementation", () => {
  const now = catalog(), seen = [sourcesSummary(now, { checked: "running" }), ...["operator-folder", "built-in", "other-source", "needs-newer-app"].map(reason => browseSections({ catalog: now, lists: { official: list(now, listed("draw", none(reason), { minAppVersion: "9.0.0" })) }, canOffer: true, step: { name: "idle" }, notice: null }))];
  const texts = value => typeof value === "string" ? [value] : value && typeof value === "object" ? Object.entries(value).filter(([key]) => key !== "target").flatMap(([, one]) => texts(one)) : [];
  expect(texts(seen).filter(text => /commit|fingerprint|hook|\bID\b|policy|catalog/i.test(text))).toEqual([]);
});
