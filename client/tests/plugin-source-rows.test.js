// SPDX-License-Identifier: LGPL-3.0-only
import { describe, expect, it } from "vitest";
import { pluginGroups, sourceRow, sourcesSummary, waitingRow } from "../pluginSourceRows.js";
import { lastCheckText, NEEDS_RESTART } from "../pluginSourceText.js";

const sources = [{ id: "official", usable: true }, { id: "homelab", usable: false }, { id: "attic", usable: true }];
const catalog = (changes = {}) => ({ storage: "ready", sources, ...changes });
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
  ])("%j", (list, usable, text) => expect(sourcesSummary(catalog({ sources: list }))).toEqual({ usable, text, restart: "", checks: [] }));
  it("7: the server needs a restart", () => expect(sourcesSummary(catalog({ storage: "needs-restart" })).restart).toBe(NEEDS_RESTART));
  it("one line for each source that was checked, or should have been, in local time", () => {
    const at = "2026-12-31T02:30:00.000Z", when = new Date(at).toLocaleString(), checked = (id, lastCheck) => ({ id, usable: true, lastCheck });
    const list = [checked("official", { at, failure: null }), { id: "attic", usable: true }, checked("lab", null), checked("homelab", { at, failure: "unreachable" })];
    expect(sourcesSummary(catalog({ sources: list })).checks).toEqual([
      { id: "official", text: lastCheckText("official", { when, failure: null }) }, { id: "homelab", text: lastCheckText("homelab", { when, failure: "unreachable" }) }]);
  });
  it("says nothing while the list is not read", () => expect([sourcesSummary(null), sourcesSummary({ plugins: [] })]).toEqual([null, null]));
});
