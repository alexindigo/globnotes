// SPDX-License-Identifier: LGPL-3.0-only
// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import TextInput from "../components/TextInput.vue";
import VaultCreation from "../components/VaultCreation.vue";
import source from "../components/VaultCreation.vue?raw";
import { tabAlertCircle, tabCheck, tabLoader2 } from "../icons.js";

enableAutoUnmount(afterEach);

const adoption = Object.freeze({ name: "house_projects", everybodyElse: "edit", operationId: "attempt" });

function fixture(fields = {}) {
  let state = Object.freeze({
    phase: "form", name: "", everybodyElse: "none", nameValid: false, editable: true, canLeave: true, ...fields,
  });
  const listeners = new Set();
  function show(fields) {
    state = Object.freeze({ ...state, ...fields });
    for (const listener of listeners) listener(state);
  }
  const stop = vi.fn(listener => listeners.delete(listener));
  const controller = {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      return () => stop(listener);
    },
    setName: vi.fn(),
    setEverybodyElse: vi.fn(),
    submit: vi.fn(),
    adopt: vi.fn(),
    chooseAnotherName: vi.fn(() => {
      show({ phase: "form", adoption: null, issue: null, editable: true, canSubmit: true });
      return true;
    }),
    cancel: vi.fn(),
    review: vi.fn(),
    retry: vi.fn(),
    inspectAgain: vi.fn(),
    openCreated: vi.fn(),
  };
  return { controller, show, stop };
}

function openForm(fixture) {
  const onClose = vi.fn();
  const view = mount(VaultCreation, { attachTo: document.body,
    props: { open: true, controller: fixture.controller, onClose } });
  return { view, onClose };
}

function byLabel(view, label) {
  return view.findAll("button").find(button => button.text() === label);
}

function rules(view) {
  return view.findAll("[data-rule-status]").map(rule => [
    rule.attributes("data-rule-status"), rule.findAll("path").map(path => path.attributes("d")),
  ]);
}

function footerActions(view) {
  return view.findAll("footer button").map(button => button.text());
}

async function escape() {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  await nextTick();
}

it("renders empty rules and defaults Everybody else to None, with responsive access and action rows", async () => {
  const f = fixture();
  const { view, onClose } = openForm(f);
  expect(view.get("h2").text()).toBe("Create a vault");
  expect(view.get("input").element.value).toBe("");
  expect(view.get("label").attributes("for")).toBe(view.get("input").attributes("id"));
  expect(view.get("ul").attributes("id")).toBe(view.get("input").attributes("aria-describedby"));
  expect(view.get("input").attributes("aria-invalid")).toBeUndefined();
  expect(view.get("input").classes()).not.toContain("!border-theme-danger");
  expect(rules(view)).toEqual([["idle", []], ["idle", []]]);
  expect(byLabel(view, "Create").element.disabled).toBe(true);
  const access = view.get("select");
  expect(access.element.selectedOptions[0].text).toBe("None");
  expect([...access.element.options].map(option => option.text)).toEqual(["None", "View", "Edit"]);
  expect(view.get(".access-level-field").classes()).toEqual(expect.arrayContaining(["!flex", "flex-col", "sm:!grid", "sm:!items-center"]));
  expect(view.get("footer").classes()).toEqual(expect.arrayContaining(["flex", "flex-wrap", "justify-end"]));
  expect(view.text()).toContain("Visitors and accounts without their own access setting.");
  expect(view.text()).toContain("You'll be an Admin of this vault.");
  await access.setValue('"view"');
  expect(f.controller.setEverybodyElse.mock.calls).toEqual([["view"]]);
  await byLabel(view, "Cancel").trigger("click");
  expect(onClose).toHaveBeenCalledOnce();
});

it("forwards the name as typed and renders the correct icon for each live rule", async () => {
  const f = fixture();
  const { view } = openForm(f);
  await view.get("input").setValue("house-projects");
  expect(f.controller.setName.mock.calls).toEqual([["house-projects"]]);
  f.show({ name: "house-projects" });
  await nextTick();
  expect(view.get("input").attributes("aria-invalid")).toBe("true");
  expect(view.get("input").classes()).toContain("!border-theme-danger");
  expect(rules(view)).toEqual([["ok", tabCheck], ["broken", tabAlertCircle]]);
  expect(byLabel(view, "Create").element.disabled).toBe(true);

  f.show({ name: "house_projects", nameValid: true, canSubmit: true });
  await nextTick();
  expect(view.get("input").element.value).toBe("house_projects");
  expect(view.get("input").attributes("aria-invalid")).toBeUndefined();
  expect(view.get("input").classes()).not.toContain("!border-theme-danger");
  expect(rules(view)).toEqual([["ok", tabCheck], ["ok", tabCheck]]);
  expect(byLabel(view, "Create").element.disabled).toBe(false);
  await byLabel(view, "Create").trigger("click");
  expect(f.controller.submit).toHaveBeenCalledOnce();
});

it.each([false, true])("keeps an existing aria-invalid attribute without opting into the danger border (reveal: %s)", async reveal => {
  const view = mount(TextInput, { props: { reveal, type: "password" }, attrs: { "aria-invalid": "grammar" } });
  expect(view.get("input").attributes("aria-invalid")).toBe("grammar");
  expect(view.classes()).not.toContain("!border-theme-danger");
  await view.setProps({ invalid: true });
  expect(view.get("input").attributes("aria-invalid")).toBe("true");
  expect(view.classes()).toContain("!border-theme-danger");
});

it("renders adoption copy and calls adopt with the exact inspected ticket", async () => {
  const f = fixture({ phase: "adoption", adoption, canAdopt: true, canChooseAnotherName: true });
  const { view } = openForm(f);
  expect(view.get("h2").text()).toBe("Adopt an existing folder");
  expect(view.text()).toContain("A folder named house_projects already exists on the server.");
  expect(view.text()).toContain("Existing access settings stay in place. If there aren't any, Everybody else starts at Edit.");
  expect(footerActions(view)).toEqual(["Choose another name", "Adopt existing folder"]);
  await byLabel(view, "Adopt existing folder").trigger("click");
  expect(f.controller.adopt).toHaveBeenCalledOnce();
  expect(f.controller.adopt.mock.calls[0][0]).toBe(adoption);
});

it.each(["Choose another name", "Close", "Escape"])("returns adoption to the same form and focuses the name via %s", async action => {
  const f = fixture({ phase: "adoption", name: adoption.name, everybodyElse: adoption.everybodyElse,
    adoption, canAdopt: true, canChooseAnotherName: true });
  const { view, onClose } = openForm(f);
  if (action === "Escape") await escape();
  else if (action === "Close") await view.get("[aria-label='Close']").trigger("click");
  else await byLabel(view, action).trigger("click");
  await nextTick();

  expect(f.controller.chooseAnotherName).toHaveBeenCalledOnce();
  expect(f.controller.chooseAnotherName.mock.calls[0][0]).toBe(adoption);
  expect(onClose).not.toHaveBeenCalled();
  expect(view.get("h2").text()).toBe("Create a vault");
  expect(view.get("input").element.value).toBe("house_projects");
  expect(view.get("select").element.selectedOptions[0].text).toBe("Edit");
  expect(document.activeElement).toBe(view.get("input").element);
});

it.each([
  ["import_required", "Folder needs an import", "No files were changed."],
  ["reconciliation_required", "Folder needs attention", "needs attention before it can be adopted."],
  ["not_a_directory", "Folder needs attention", "can't use the existing item as a vault folder."],
])("offers only a dismissible Choose another name action for %s", async (issue, title, copy) => {
  const f = fixture({ phase: "uncertain", issue, name: "house_projects", everybodyElse: "view",
    canLeave: true, canReview: true, canChooseAnotherName: true });
  const { view, onClose } = openForm(f);
  expect(view.get("h2").text()).toBe(title);
  expect(view.get("[role='alert']").text()).toContain(copy);
  expect(footerActions(view)).toEqual(["Choose another name"]);
  expect(view.get("[aria-label='Close']").element.disabled).toBe(false);
  await escape();
  expect(onClose).toHaveBeenCalledOnce();
  expect(f.controller.chooseAnotherName).not.toHaveBeenCalled();
  await byLabel(view, "Choose another name").trigger("click");
  await nextTick();
  expect(f.controller.chooseAnotherName.mock.calls).toEqual([[]]);
  expect(view.get("input").element.value).toBe("house_projects");
  expect(view.get("select").element.selectedOptions[0].text).toBe("View");
  expect(document.activeElement).toBe(view.get("input").element);
});

it.each([
  ["create", "form", "Creating vault..."],
  ["adopt", "adoption", "Adopting folder..."],
  ["status", "uncertain", "Checking status..."],
  ["open", "created_navigation_failed", "Opening vault..."],
])("renders the locked submitted summary and loader while busy with %s", async (busy, phase, text) => {
  const f = fixture({ phase, busy, name: "house_projects", everybodyElse: "edit", canLeave: false });
  const { view, onClose } = openForm(f);
  expect(view.get("h2").text()).toBe("Create a vault");
  expect(view.get("[aria-label='Close']").element.disabled).toBe(true);
  expect(view.findAll("dl div").map(row => [row.get("dt").text(), row.get("dd").text()])).toEqual([
    ["Vault name", "house_projects"], ["Everybody else", "Edit"],
  ]);
  const status = view.get("[role='dialog'] [role='status']");
  expect(status.text()).toContain(text);
  expect(status.findAll("path").map(path => path.attributes("d"))).toEqual(tabLoader2);
  expect(view.find("input").exists()).toBe(false);
  expect(footerActions(view)).toEqual([]);
  await escape();
  expect(onClose).not.toHaveBeenCalled();
});

it.each([
  ["adoption", { phase: "adoption", adoption, canLeave: true, canAdopt: true, canChooseAnotherName: true },
    "A folder named house_projects already exists on the server.", false],
  ["uncertainty", { phase: "uncertain", issue: "outcome_unknown", canReview: true, canRetry: true },
    "The connection was lost before we could confirm whether the vault was created.", false],
  ["confirmed refusal", { phase: "uncertain", issue: "conflict", canLeave: true, canChooseAnotherName: true },
    "The server couldn't use this name for the vault.", true],
  ["created but unavailable", { phase: "created_unavailable", canLeave: true },
    "house_projects isn't available yet.", false],
])("updates the same live region from pending to %s", async (_, outcome, message, refusal) => {
  const f = fixture({ busy: "create", name: "house_projects", canLeave: false });
  const { view } = openForm(f);
  const pending = view.get("[role='dialog'] [role='status']");
  expect(pending.text()).toContain("Creating vault...");

  f.show({ ...outcome, busy: null });
  await nextTick();

  const status = view.get("[role='dialog'] [role='status']");
  expect(status.element).toBe(pending.element);
  expect(status.attributes("aria-atomic")).toBe("true");
  expect(status.text()).toContain(message);
  expect(status.text()).not.toContain("Creating vault...");
  expect(status.element.contains(view.get("footer").element)).toBe(false);
  expect(status.find("[role='alert']").exists()).toBe(refusal);
});

it("announces confirmed creation in the existing handoff region; dismissing it leaves the controller alone", async () => {
  const f = fixture({ busy: "create", canLeave: false, name: "house_projects" });
  const { view, onClose } = openForm(f);
  const notice = view.get("[role='status']:not([role='dialog'] *)");
  expect(notice.text()).toBe("");

  f.show({ phase: "created" });
  await nextTick();

  const opening = view.get("[role='status']");
  expect(opening.element).toBe(notice.element);
  expect(opening.text()).toContain("Vault created");
  expect(opening.text()).toContain("Opening house_projects...");
  expect(view.find("[role='dialog']").exists()).toBe(false);
  await view.get("[aria-label='Dismiss notice']").trigger("click");
  expect(notice.text()).toBe("");
  expect(onClose).not.toHaveBeenCalled();
  f.show({ phase: "opened", busy: null, canLeave: true });
  await nextTick();
  expect(footerActions(view)).toEqual(["Done"]);
  await byLabel(view, "Done").trigger("click");
  expect(onClose).toHaveBeenCalledOnce();
});

it("shows a safe unavailable reason with no second creation or unusable Open", async () => {
  const f = fixture({ phase: "created_unavailable", name: "house_projects", issue: "/private/storage",
    receipt: { reason: "storage_unavailable", canonicalUrl: "/private/storage" } });
  const { view, onClose } = openForm(f);
  expect(view.get("h2").text()).toBe("Vault created");
  expect(view.text()).toContain("house_projects isn't available yet. The server can't access the vault's storage.");
  expect(view.text()).toContain("Ask the person running this server to check its storage.");
  expect(view.text()).not.toContain("/private/storage");
  expect(footerActions(view)).toEqual(["Done"]);
  await byLabel(view, "Done").trigger("click");
  expect(onClose).toHaveBeenCalledOnce();
});

it("offers to open the saved destination after the browser handoff fails", async () => {
  const f = fixture({ phase: "created_navigation_failed", name: "house_projects", canOpenCreated: true });
  const { view } = openForm(f);
  expect(view.text()).toContain("house_projects is ready, but this tab couldn't open it.");
  expect(footerActions(view)).toEqual(["Done", "Open vault"]);
  await byLabel(view, "Open vault").trigger("click");
  expect(f.controller.openCreated).toHaveBeenCalledOnce();
  expect(f.controller.submit).not.toHaveBeenCalled();
});

it("keeps a lost reply locked and forwards Check status and Retry to their distinct intents", async () => {
  const f = fixture({ phase: "uncertain", issue: "outcome_unknown", name: "house_projects", canLeave: false, canReview: true, canRetry: true });
  const { view, onClose } = openForm(f);
  expect(view.get("h2").text()).toBe("Vault creation status");
  expect(view.text()).toContain("The connection was lost before we could confirm whether the vault was created.");
  expect(view.text()).toContain("Retrying won't create a second vault.");
  expect(footerActions(view)).toEqual(["Retry same request", "Check status"]);
  expect(view.get("[aria-label='Close']").element.disabled).toBe(true);
  expect(view.find("input").exists()).toBe(false);
  await escape();
  expect(onClose).not.toHaveBeenCalled();
  expect(byLabel(view, "Check status").attributes("data-variant")).toBe("cta");
  expect(byLabel(view, "Retry same request").attributes("data-variant")).toBe("secondary");
  await byLabel(view, "Check status").trigger("click");
  await byLabel(view, "Retry same request").trigger("click");
  expect(f.controller.review).toHaveBeenCalledOnce();
  expect(f.controller.retry).toHaveBeenCalledOnce();
  expect(f.controller.submit).not.toHaveBeenCalled();

  f.show({ issue: "status_not_found", canRetry: false });
  await nextTick();
  expect(footerActions(view)).toEqual(["Check status"]);
  f.show({ canInspectAgain: true });
  await nextTick();
  await byLabel(view, "Try original create again").trigger("click");
  expect(f.controller.inspectAgain).toHaveBeenCalledOnce();
});

it("releases its old subscription on controller replacement and the current one on unmount", async () => {
  const first = fixture({ name: "old_vault" });
  const second = fixture({ name: "new_vault" });
  const { view } = openForm(first);
  expect(view.get("input").element.value).toBe("old_vault");
  await view.setProps({ controller: second.controller });
  expect(first.stop).toHaveBeenCalledOnce();
  first.show({ name: "stale" });
  second.show({ name: "current" });
  await nextTick();
  expect(view.get("input").element.value).toBe("current");
  view.unmount();
  expect(second.stop).toHaveBeenCalledOnce();
});

it("does not import transport or token storage in the view", () => {
  expect(source).not.toMatch(/\b(?:api|tokenStorage)\.js\b/);
});
