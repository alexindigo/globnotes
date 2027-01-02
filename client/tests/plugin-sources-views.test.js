// SPDX-License-Identifier: LGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import PluginInventorySettingsPage from "../components/PluginInventorySettingsPage.vue";
import PluginReviewDialog from "../components/PluginReviewDialog.vue";
enableAutoUnmount(afterEach);

const tick = (key, changes = {}) => ({ key, on: false, disabled: false, label: "Allow this connection", ...changes });
const view = (changes = {}) => ({ id: "journal", title: "Turn on plugin", name: "Daily journal 1.1.0", origin: "By globnotes, from Official", about: "Notes.", end: "This changes only this vault.",
  groups: [{ title: "What it can do", items: [{ text: "Connect to one.test", detail: "Blocked now.", tick: tick("host:one.test") }, { text: "Connect to two.test", detail: "Included in any address.", tick: tick("host:two.test", { on: true, disabled: true }) }, { text: "Run on the server" }] }],
  cancel: "Cancel", confirm: "Turn on", busy: "Turning on...", note: null, ended: false, sending: false, rereading: false, ...changes });
const row = (id, changes = {}) => ({ id, name: id, enabled: true, canToggle: true, hasServer: false, attention: [], pages: [], permission: {}, recovery: null, sourceNotes: [], ...changes });

describe("the review dialog", () => {
  const show = changes => mount(PluginReviewDialog, { attachTo: document.body, props: { view: view(changes), onTick: vi.fn(), onConfirm: vi.fn(), onCancel: vi.fn() } });
  const buttons = wrapper => wrapper.findAll(".settings-actions button").map(button => [button.text(), button.element.disabled]);
  it("is named by its title, and each tick by its line with its effect as description", async () => {
    const wrapper = show(), dialog = wrapper.get("[role=dialog]"), [one, two] = wrapper.findAll("input[type=checkbox]");
    expect(document.getElementById(dialog.attributes("aria-labelledby")).textContent).toBe("Turn on plugin");
    expect([one, two].map(box => [box.attributes("aria-label"), document.getElementById(box.attributes("aria-describedby")).textContent, box.element.checked, box.element.disabled])).toEqual([
      ["Allow this connection, Connect to one.test", "Blocked now.", false, false], ["Allow this connection, Connect to two.test", "Included in any address.", true, true]]);
    await one.setValue(true); await wrapper.get("[data-plugin-review-confirm]").trigger("click"); await wrapper.findAll(".settings-actions button")[0].trigger("click");
    const { onTick, onConfirm, onCancel } = wrapper.props(); expect([onTick.mock.calls, onConfirm.mock.calls.length, onCancel.mock.calls.length]).toEqual([[["host:one.test"]], 1, 1]);
  });
  it("has no usable control while it sends, and keeps the focus inside", async () => {
    const wrapper = show(); wrapper.get("[data-plugin-review-confirm]").element.focus(); await wrapper.setProps({ view: view({ sending: true }) });
    expect([buttons(wrapper), wrapper.get("[aria-label=Close]").element.disabled, wrapper.findAll("input").every(box => box.element.disabled)]).toEqual([[["Cancel", true], ["Turning on...", true]], true, true]);
    expect([wrapper.get("[role=dialog]").element.contains(document.activeElement), document.activeElement === document.body, wrapper.get("[role=status]").text()]).toEqual([true, false, "Turning on..."]);
  });
  it("can be cancelled while the review is read again", () => {
    const wrapper = show({ rereading: true });
    expect([buttons(wrapper), wrapper.get("[aria-label=Close]").element.disabled, wrapper.findAll("input").every(box => box.element.disabled)]).toEqual([[["Cancel", false], ["Turn on", true]], false, true]);
  });
  it("gives a note the focus; an ended review can only be closed", async () => {
    const wrapper = show(); await wrapper.setProps({ view: view({ note: { text: "Changed meanwhile." } }) }); await flushPromises();
    expect([document.activeElement.textContent, document.activeElement.getAttribute("role"), buttons(wrapper).length]).toEqual(["Changed meanwhile.", "alert", 2]);
    await wrapper.setProps({ view: view({ note: { text: "Damaged." }, ended: true }) });
    expect([buttons(wrapper), wrapper.findAll("input").every(box => box.element.disabled)]).toEqual([[["Close", false]], true]);
  });
});

describe("the Plugins page", () => {
  const target = { id: "journal" }, turnOn = { label: "Turn on", name: "Turn on Journal", target }, update = { label: "Review update", name: "Review update of Draw", target: { id: "draw" } };
  const journal = changes => row("journal", { enabled: false, canToggle: false, sourceLine: "Version 1.1.0 from Official", offer: { text: "Installed, but not used in this vault yet.", turnOn }, ...changes });
  const draw = changes => row("draw", { offer: { text: "Version 1.3.0 is available.", update }, ...changes });
  const show = (groups, props = {}) => mount(PluginInventorySettingsPage, { attachTo: document.body, props: { groups, autoEnable: { value: true, canToggle: true }, onVersionReview: vi.fn(), onVersionCheck: vi.fn(), onExpansion: vi.fn(), ...props } });
  const inRow = (wrapper, id) => wrapper.get(`[data-plugin-inventory-id="${id}"]`);
  it("shows groups, where a plugin comes from, and a button that names it", async () => {
    const wrapper = show([{ id: "source", title: "Installed from sources", rows: [journal(), draw()] }, { id: "built-in", title: "Built in", rows: [row("mark")] }], { sources: { text: "Official. Set by the server configuration.", restart: "" } });
    expect(wrapper.findAll("h3").map(heading => heading.text())).toEqual(["Installed from sources", "Built in"]);
    expect([wrapper.get("[data-plugin-sources]").text(), inRow(wrapper, "journal").find("[role=switch]").exists(), inRow(wrapper, "draw").find("[role=switch]").exists()]).toEqual(["Plugin sourcesOfficial. Set by the server configuration.", false, true]);
    await wrapper.get('[aria-label="Turn on Journal"]').trigger("click"); await wrapper.get('[aria-label="Review update of Draw"]').trigger("click");
    expect(wrapper.props("onVersionReview").mock.calls).toEqual([[target], [{ id: "draw" }]]);
  });
  it("automatic updates come right after new plugins, each with its own switch and recovery", async () => {
    const autoUpdate = { value: false, canToggle: true, help: "When on.", note: "", recovery: null }, onAutoEnable = vi.fn(), onAutoUpdate = vi.fn();
    const wrapper = show([], { autoUpdate, onAutoEnable, onAutoUpdate, sources: { text: "Official.", restart: "" } });
    const labels = () => wrapper.findAll(".setting-row-label").map(label => label.text()), update = () => wrapper.get('[data-plugin-policy="auto-update"]');
    expect(labels()).toEqual(["Turn on new plugins automatically", "Update plugins automatically", "Plugin sources"]);
    const button = update().get("[role=switch]"), named = name => document.getElementById(button.attributes(name)).textContent;
    expect([button.attributes("aria-checked"), named("aria-labelledby"), named("aria-describedby")]).toEqual(["false", "Update plugins automatically", "When on."]);
    await button.trigger("click"); expect([onAutoUpdate.mock.calls.length, onAutoEnable.mock.calls.length]).toEqual([1, 0]);
    await wrapper.setProps({ autoUpdate: { ...autoUpdate, value: true, canToggle: false, note: "Set by the server configuration" } });
    expect([update().find("[role=switch]").exists(), update().get(".setting-row-control").text(), update().get("[role=note]").text()]).toEqual([false, "On", "Set by the server configuration"]);
    await wrapper.setProps({ autoUpdate: { ...autoUpdate, canToggle: false, recovery: { text: "Not known.", canReview: true } } });
    expect(wrapper.findAll("[data-inventory-recovery]").map(one => [one.get("p").text(), one.element.previousElementSibling === update().element])).toEqual([["Not known.", true]]);
    await wrapper.setProps({ autoUpdate: null }); expect(labels()).toEqual(["Turn on new plugins automatically", "Plugin sources"]);
  });
  it("the last checks are below the names of the sources", async () => {
    const sources = { text: "Official.", restart: "", checks: [{ id: "official", text: "Official: checked." }, { id: "lab", text: "Lab: failed." }] }, wrapper = show([], { sources });
    const lines = () => wrapper.get("[data-plugin-sources]").findAll("p").map(line => line.text()).filter(Boolean);
    expect([lines(), wrapper.findAll("[role=alert]").length]).toEqual([["Official.", "Official: checked.", "Lab: failed."], 0]);
    await wrapper.setProps({ sources: { ...sources, checks: [] } }); expect(lines()).toEqual(["Official."]);
  });
  it("one group without a heading, and no sources row before the list is read", () => {
    const wrapper = show([{ id: "built-in", rows: [row("mark")] }]); expect([wrapper.findAll("h3").length, wrapper.find("[data-plugin-sources]").exists()]).toEqual([0, false]);
  });
  it("the pressed button keeps the focus and is announced while the review opens", async () => {
    const wrapper = show([{ id: "source", rows: [journal()] }]), button = wrapper.get('[aria-label="Turn on Journal"]'); button.element.focus();
    await wrapper.setProps({ groups: [{ id: "source", rows: [journal({ opening: true })] }] });
    expect([button.text(), button.attributes("aria-disabled"), button.element.disabled, document.activeElement === button.element, wrapper.get("[data-plugin-opening]").text()]).toEqual(["Opening...", "true", false, true, "Opening..."]);
  });
  it.each([
    ["the switch", { offer: null, canToggle: true, notice: { text: "The plugin is on.", tone: "status" } }, element => element.getAttribute("role") === "switch"],
    ["the check", { offer: null, unknown: { text: "The connection was lost.", checking: false } }, element => element.textContent.trim() === "Check current status"],
    ["the name", { offer: null, notice: { text: "The plugin is on.", tone: "status" } }, element => element.textContent === "journal"],
  ])("after a result the focus goes to %s of that row", async (_name, after, matches) => {
    const wrapper = show([{ id: "source", rows: [journal()] }]); wrapper.get('[aria-label="Turn on Journal"]').element.focus(); await wrapper.setProps({ reviewing: "journal" }); document.activeElement.blur();
    const status = inRow(wrapper, "journal").get("[role=status]").element;
    await wrapper.setProps({ reviewing: undefined, groups: [{ id: "source", rows: [journal(after)] }] }); await flushPromises();
    expect([matches(document.activeElement), inRow(wrapper, "journal").element.contains(document.activeElement), inRow(wrapper, "journal").get("[role=status]").element === status]).toEqual([true, true, true]);
  });
  it("a failure is an alert; a lost connection can be checked", async () => {
    const wrapper = show([{ id: "source", rows: [journal({ notice: { text: "It did not work.", tone: "alert" } }), draw({ offer: null, unknown: { text: "The connection was lost.", checking: false } })] }]);
    expect(wrapper.findAll("[role=alert]").map(alert => alert.text())).toEqual(["It did not work.", "The connection was lost."]);
    await inRow(wrapper, "draw").findAll("button").find(button => button.text() === "Check current status").trigger("click"); expect(wrapper.props("onVersionCheck").mock.calls).toEqual([[]]);
  });
  it("says at the top what has no row, and that the server needs a restart", () => {
    const wrapper = show([], { stepNotice: { notice: { text: "Journal: gone.", tone: "alert" }, unknown: null }, sources: { text: "x", restart: "Restart the server." } });
    expect(wrapper.findAll("[role=alert]").map(alert => alert.text())).toEqual(["Restart the server.", "Journal: gone."]);
  });
});
