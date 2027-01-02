// SPDX-License-Identifier: LGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import PluginInventorySettingsPage from "../components/PluginInventorySettingsPage.vue";
import PluginBrowsePage from "../components/PluginBrowsePage.vue";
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
    const wrapper = show([{ id: "source", title: "Installed from sources", rows: [journal(), draw()] }, { id: "built-in", title: "Built in", rows: [row("mark")] }], { sources: { text: "Official. Set by the server configuration.", restart: "", canRead: false, result: "", failures: [] } });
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
    const wrapper = show([], { stepNotice: { notice: { text: "Journal: gone.", tone: "alert" }, unknown: null }, sources: { text: "x", restart: "Restart the server.", result: "", failures: [] } });
    expect(wrapper.findAll("[role=alert]").map(alert => alert.text())).toEqual(["Restart the server.", "Journal: gone."]);
  });
});

describe("the sources row", () => {
  const show = view => mount(PluginInventorySettingsPage, { attachTo: document.body, props: { groups: [], sources: { text: "Official.", restart: "", canRead: true, checking: false, result: "", failures: [], ...view }, onSourcesCheck: vi.fn(), onBrowse: vi.fn() } });
  it("has two buttons, and says what the check found", async () => {
    const wrapper = show(), [check, browse] = wrapper.get("[data-plugin-sources]").findAll("button"), status = wrapper.get("[data-plugin-sources] [role=status]").element;
    expect([check.text(), browse.text(), browse.attributes("aria-label")]).toEqual(["Check for updates", "Browse", "Browse plugins"]);
    await check.trigger("click"); await browse.trigger("click"); expect([wrapper.props("onSourcesCheck").mock.calls.length, wrapper.props("onBrowse").mock.calls.length]).toEqual([1, 1]);
    await wrapper.setProps({ sources: { ...wrapper.props("sources"), checking: true, result: "Looking for updates..." } }); expect([check.attributes("aria-disabled"), status.textContent]).toEqual(["true", "Looking for updates..."]);
    await wrapper.setProps({ sources: { ...wrapper.props("sources"), checking: false, result: "1 update found.", failures: [{ id: "h", text: "Homelab failed." }] } });
    expect([wrapper.get("[data-plugin-sources] [role=status]").element === status, status.textContent, wrapper.get("[data-plugin-sources] [role=alert]").text()]).toEqual([true, "1 update found.", "Homelab failed."]);
  });
  it("has none without a source", () => expect(show({ canRead: false }).findAll("[data-plugin-sources] button")).toEqual([]));
});

describe("the Browse page", () => {
  const plugin = (id, changes) => ({ id, name: id, line: "Version 1 by T", description: "D", note: "", problem: "", status: "", action: null, opening: false, unknown: null, notice: null, ...changes });
  const section = (id, changes) => ({ id, name: id, status: "", failure: "", rows: [], retryName: `Retry ${id}`, ...changes });
  const install = { label: "Install", name: "Install Book", target: { id: "book", name: "Book" } };
  const show = (sections, props = {}) => mount(PluginBrowsePage, { attachTo: document.body, props: { sections, restart: "", onBack: vi.fn(), onRetry: vi.fn(), onVersionReview: vi.fn(), onVersionCheck: vi.fn(), ...props } });
  it("starts at its title, and has a button only where something is offered", async () => {
    const wrapper = show([section("Official", { rows: [plugin("book", { action: install }), plugin("journal", { status: "Installed" }), plugin("kanban", { problem: "Needs more." })] })]); await flushPromises();
    expect([document.activeElement.textContent, wrapper.findAll("article").map(row => row.findAll("button").map(button => button.attributes("aria-label")))]).toEqual(["Browse plugins", [["Install Book"], [], []]]);
    await wrapper.get('[aria-label="Install Book"]').trigger("click"); await wrapper.findAll("button").find(button => button.text() === "Back to Plugins").trigger("click");
    expect([wrapper.props("onVersionReview").mock.calls, wrapper.props("onBack").mock.calls.length]).toEqual([[[install.target]], 1]);
  });
  it("Retry names its source and leaves the focus in its section", async () => {
    const wrapper = show([section("Homelab", { failure: "Homelab can't be reached right now." })], { onRetry: () => wrapper.setProps({ sections: [section("Homelab", { status: "Looking in Homelab..." })] }) });
    expect(wrapper.get("[role=alert]").text()).toBe("Homelab can't be reached right now."); const status = wrapper.get("[data-plugin-source] [role=status]").element;
    wrapper.get('[aria-label="Retry Homelab"]').element.focus(); await wrapper.get('[aria-label="Retry Homelab"]').trigger("click"); await flushPromises();
    expect([document.activeElement.dataset.pluginSource, status.isConnected, status.textContent]).toEqual(["Homelab", true, "Looking in Homelab..."]);
  });
  it("two sources with the same plugin: the focus goes to the row that says what happened", async () => {
    const both = first => ["Official", "Homelab"].map((id, index) => section(id, { rows: [plugin("book", { status: "Installed", notice: first === index ? { text: "Done.", tone: "status" } : null })] }));
    for (const index of [0, 1]) {
      const wrapper = show(both(null), { reviewing: "book" }); await flushPromises(); document.activeElement.blur(); await wrapper.setProps({ reviewing: undefined, sections: both(index) }); await flushPromises();
      expect(document.activeElement.closest("[data-plugin-source]")?.dataset.pluginSource).toBe(["Official", "Homelab"][index]); wrapper.unmount();
    }
  });
  it("after an install the focus goes to the plugin's name", async () => {
    const wrapper = show([section("Official", { rows: [plugin("book", { action: install })] })]); await wrapper.setProps({ reviewing: "book" }); document.activeElement.blur();
    await wrapper.setProps({ reviewing: undefined, sections: [section("Official", { rows: [plugin("book", { status: "Installed", notice: { text: "Version 1 is installed.", tone: "status" } })] })] }); await flushPromises();
    expect([document.activeElement.tagName, document.activeElement.textContent, wrapper.get("article [role=status]").text()]).toEqual(["H4", "book", "Version 1 is installed."]);
  });
});
