// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { bootServer } from "../../../tests/helpers/boot.ts";
import { repositoryBuild } from "../../../tests/helpers/completed_build.ts";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { tabAlertCircle, tabCheck, tabChevronDown, tabClose } from "../../icons.js";
import { applicationServer } from "./http-origin.mjs";
import { fixtureScope } from "./fixture-ownership.mjs";
import { captureNativeDiagnostics } from "./harness-helpers.mjs";
import { nativeSession } from "./native-cdp-session.mjs";
import { finalizeNativeCase, runWithNativeDiagnostics } from "./native-case-finalization.mjs";
import { createNoteResponseGate } from "./native-response-gate.mjs";
import { fillNativeInput, selectAccessLevel } from "./settings-access-native.mjs";
import { showSidebar } from "./sidebar-navigation-native.mjs";

const top = '[data-modal-top="true"]';
const dialog = `${top} [role="dialog"]`;
const nameField = `${dialog} input[aria-describedby$="-rules"]`;
const levelField = `${dialog} .access-level-field select`;
const editor = ".content-column .cm-content[contenteditable=true]";
const sidebarClose = '[title="Close sidebar"]';
const viewportCases = [
  { label: "desktop-light", width: 1280, height: 900, dark: false },
  { label: "desktop-dark", width: 1280, height: 900, dark: true },
  { label: "phone-light", width: 360, height: 640, dark: false },
];
const setupAccount = { login: "alex", password: "native-vault-fixture-password" };

async function setViewport(session, { width, height, dark }) {
  await session.send("Emulation.setDeviceMetricsOverride", {
    width, height, deviceScaleFactor: 1, mobile: false,
  });
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }],
  });
  await session.poll(`innerWidth === ${width} && innerHeight === ${height} &&
    document.body.classList.contains("dark") === ${dark}`);
}

async function capture(session, artifacts, name) {
  await captureNativeDiagnostics(session, { imagePaths: [`${artifacts}/${name}.png`] });
}

async function expectDialog(session, title) {
  await session.poll(`document.querySelector(${JSON.stringify(`${dialog} h2`)})?.textContent === ${JSON.stringify(title)}`);
}

async function geometry(session, kind, viewport) {
  const facts = await session.read(dialog, `(() => {
    const modal = document.querySelector(${JSON.stringify(dialog)});
    const rect = el => el?.getBoundingClientRect().toJSON();
    const paths = (owner, selector) => [...owner.querySelectorAll(selector)].map(el => el.getAttribute("d"));
    const title = modal.querySelector("h2");
    const footer = modal.querySelector("footer");
    const input = modal.querySelector("input[aria-describedby$='-rules']");
    const select = modal.querySelector("[data-settings-select]");
    const selectIcon = select?.querySelector("[data-select-icon]");
    const ruleLines = [...modal.querySelectorAll("[data-rule-status]")];
    return {
      viewport: [innerWidth, innerHeight, devicePixelRatio],
      dark: document.body.classList.contains("dark"),
      pageOverflow: document.documentElement.scrollWidth - innerWidth,
      overflow: modal.scrollWidth - modal.clientWidth,
      modal: rect(modal),
      title: { text: title.textContent, bounds: rect(title), overflow: title.scrollWidth - title.clientWidth },
      close: rect(modal.querySelector("[aria-label=Close]")),
      closePaths: paths(modal, "[aria-label=Close] svg path"),
      footer: rect(footer),
      actions: [...footer.querySelectorAll("button")].map(el => ({
        label: el.textContent.trim(), bounds: rect(el), disabled: el.disabled,
        overflow: el.scrollWidth - el.clientWidth,
      })),
      labels: [...modal.querySelectorAll("label")].map(el => ({
        text: el.textContent.trim(), target: el.control?.tagName,
        bounds: rect(el), overflow: el.scrollWidth - el.clientWidth,
      })),
      input: rect(input), inputInvalid: input?.getAttribute("aria-invalid"),
      border: input ? getComputedStyle(input).borderTopColor : null,
      danger: getComputedStyle(document.documentElement).getPropertyValue("--theme-danger").trim(),
      rules: ruleLines.map(el => ({
        text: el.textContent.trim(), status: el.dataset.ruleStatus, bounds: rect(el),
        paths: paths(el, "svg path"),
      })),
      select: rect(select),
      selectIcon: rect(selectIcon),
      chevron: rect(selectIcon?.querySelector("svg")),
      chevronPaths: select ? paths(select, "[data-select-icon] svg path") : [],
    };
  })()`);
  const fail = JSON.stringify({ viewport, kind, facts });
  const near = (a, b, tolerance = 0.5) => assert(Math.abs(a - b) <= tolerance, fail);
  const center = (bounds, axis) => bounds[axis] + bounds[axis === "x" ? "width" : "height"] / 2;
  const contains = (outer, inner) =>
    inner.width > 0 && inner.height > 0 && outer.left <= inner.left + 1 &&
    inner.right <= outer.right + 1 && outer.top <= inner.top + 1 &&
    inner.bottom <= outer.bottom + 1;
  assertEquals(facts.viewport, [viewport.width, viewport.height, 1], fail);
  assertEquals(facts.dark, viewport.dark, fail);
  near(center(facts.modal, "x"), viewport.width / 2);
  near(center(facts.modal, "y"), viewport.height / 2);
  assert(facts.pageOverflow <= 1 && facts.overflow <= 1, fail);
  assert(facts.title.overflow <= 1 && facts.title.bounds.right <= facts.close.left, fail);
  near(center(facts.title.bounds, "y"), center(facts.close, "y"));
  assertEquals(facts.closePaths, tabClose, fail);
  assert(contains(facts.modal, facts.footer), fail);
  const [first, second] = facts.actions;
  assertEquals(facts.actions.map(({ label, disabled }) => [label, disabled]),
    kind === "adoption"
      ? [["Choose another name", false], ["Adopt existing folder", false]]
      : [["Cancel", false], ["Create", kind === "invalid"]], fail);
  for (const action of facts.actions) {
    assert(contains(facts.footer, action.bounds) && action.overflow <= 1, fail);
  }
  assert(first.bounds.right <= second.bounds.left || first.bounds.bottom <= second.bounds.top, fail);
  near(second.bounds.right, facts.footer.right);
  if (kind === "adoption") return facts;

  const [name, access] = facts.labels;
  assertEquals(facts.labels.map(({ text, target }) => [text, target]), [
    ["Vault name", "INPUT"], ["Everybody else", "SELECT"],
  ], fail);
  for (const label of facts.labels) assert(label.overflow <= 1 && contains(facts.modal, label.bounds), fail);
  assert(contains(facts.modal, facts.input) && contains(facts.modal, facts.select), fail);
  assert(name.bounds.bottom <= facts.input.top && facts.input.bottom <= facts.rules[0].bounds.top, fail);
  assert(facts.rules[0].bounds.bottom <= facts.rules[1].bounds.top && facts.rules[1].bounds.bottom <= access.bounds.top, fail);
  if (viewport.width === 360) {
    assert(facts.select.top >= access.bounds.bottom, fail);
    near(facts.select.left, facts.input.left);
  } else {
    near(facts.select.right, facts.input.right);
    assert(access.bounds.right <= facts.select.left && access.bounds.top < facts.select.bottom, fail);
  }
  near(facts.input.height, 44);
  near(facts.select.height, 44);
  near(facts.selectIcon.width, 44);
  near(facts.selectIcon.height, 44);
  near(center(facts.selectIcon, "x"), center(facts.chevron, "x"));
  near(center(facts.select, "y"), center(facts.chevron, "y"));
  assertEquals(facts.chevronPaths, tabChevronDown, fail);
  assertEquals(facts.rules.map(({ text, status, paths }) => [text, status, paths]), [
    ["Start with a lowercase letter.", "ok", tabCheck],
    ["Use only lowercase letters, digits, and underscores.", kind === "invalid" ? "broken" : "ok",
      kind === "invalid" ? tabAlertCircle : tabCheck],
  ], fail);
  assertEquals(facts.inputInvalid, kind === "invalid" ? "true" : null, fail);
  if (kind === "invalid") assertEquals(facts.border.match(/\d+/g), facts.danger.match(/\d+/g), fail);
  return facts;
}

async function openCreationFromSettings(session) {
  await showSidebar(session);
  await session.click('aside [aria-label="Settings"]');
  const action = `${top} [data-settings-action="create-vault"]`;
  const entry = await session.read(action, `document.querySelector(${JSON.stringify(action)})
    .closest(".settings-nav-group").querySelector("h3").textContent.trim()`);
  assertEquals(entry, "Your account");
  await session.click(action);
  await expectDialog(session, "Create a vault");
}

async function noteText(session, text) {
  await session.poll(`[...document.querySelectorAll(${JSON.stringify(`${editor} .cm-line`)})]
    .map(line => line.textContent).join("\\n") === ${JSON.stringify(text)}`);
}

async function replaceEditor(session, text) {
  await session.click(editor);
  await session.key("a", { modifiers: 2, code: "KeyA", windowsVirtualKeyCode: 65 });
  await session.type(text);
  await noteText(session, text);
}

async function closeSidebar(session) {
  const visible = `!!document.querySelector(${JSON.stringify(sidebarClose)})?.offsetWidth`;
  if (await session.evaluate(visible)) {
    await session.click(sidebarClose);
    await session.poll(`!(${visible})`);
  }
}

async function sourceEditor(session) {
  await closeSidebar(session);
  if (!await session.evaluate(`!!document.querySelector(${JSON.stringify(editor)})`)) {
    await session.button("Source", ".content-column");
  }
  await session.poll(`!!document.querySelector(${JSON.stringify(editor)})`);
}

async function newNote(session, title, bytes) {
  await session.click('button[title="New note"]');
  await session.poll("location.pathname === '/_/new'");
  await fillNativeInput(session, 'input[placeholder="Title"]', title);
  await sourceEditor(session);
  await replaceEditor(session, bytes);
  await session.button("Save", ".content-column");
  await session.poll(`location.pathname === ${JSON.stringify(`/${title}`)}`);
  await session.poll(`document.querySelector('.content-column [aria-busy="true"]') === null`);
}

async function list(session) {
  return await session.evaluate(`fetch("/_/api/vaults").then(async reply => {
    if (!reply.ok) throw new Error("vault list: " + reply.status);
    return await reply.json();
  })`);
}

async function logo(session, suffix) {
  return await session.read(`[data-vault-suffix]`, `(() => {
    const node = [...document.querySelectorAll("[data-vault-suffix]")]
      .find(el => el.getBoundingClientRect().width > 0);
    const brand = node.previousElementSibling.querySelector("svg");
    const a = node.getBoundingClientRect(), b = brand.getBoundingClientRect();
    const font = getComputedStyle(node);
    return {
      suffix: node.textContent,
      delta: Math.abs(a.top + a.height / 2 - b.top - b.height / 2),
      color: font.color.match(/\\d+/g),
      muted: getComputedStyle(document.documentElement).getPropertyValue("--theme-text-very-muted").match(/\\d+/g),
      brandWidth: b.width,
    };
  })()`).then(facts => {
    assertEquals(facts.suffix, suffix);
    assertEquals(facts.color, facts.muted);
    assert(facts.delta <= 0.5 && facts.brandWidth > 0, JSON.stringify(facts));
    return facts;
  });
}

function observeCreationTraffic(session) {
  const events = [];
  const stop = session.page.onEvent(({ method, params }) => {
    if (method !== "Network.requestWillBeSent") return;
    const path = new URL(params.request.url).pathname;
    if (path === "/_/api/vaults" && params.request.method === "POST") {
      events.push(JSON.parse(params.request.postData).name);
    }
    if (path === "/_/api/notes/Seed" && params.request.method === "PATCH") {
      events.push("save sent");
    }
  });
  return { events, stop };
}

function heldSave(gate) {
  return waitUntil(() => {
    if (gate.error) throw gate.error;
    return gate.responses.length ? done(gate.responses[0]) : pending({ sent: gate.records.length });
  }, { label: "the original note's PATCH response is held" });
}

async function saveAndOpenWork(session, savedPath, edited, traffic) {
  const gate = await createNoteResponseGate(session, { methods: ["PATCH"] });
  let error;
  try {
    await session.button("Save", top);
    const response = await heldSave(gate);
    assertEquals([response.path, response.backendStatus], ["/_/api/notes/Seed", 200]);
    assertEquals(await Deno.readTextFile(savedPath), edited);
    assertEquals(traffic.events, ["save sent"]);
    // The browser can send the create request before CDP reports
    // loadingFinished. Record release at the held response's actual boundary.
    traffic.events.push("save response released");
    await response.release();
    await session.poll(`location.pathname === '/work/' && !document.querySelector('.identity-dialog')`);
    assertEquals(traffic.events, ["save sent", "save response released", "work"]);
    return await session.evaluate("({ href: location.href, secure: isSecureContext })");
  } catch (cause) {
    error = cause;
    throw cause;
  } finally {
    await finalizeNativeCase({ error, cleanup: [gate.close] });
  }
}

async function exercise(session, server, root, artifacts, result) {
  const url = path => server.baseUrl + path;
  await session.goto(url("/"));
  await session.poll("!!document.querySelector('#setup-login')");
  const setup = await session.read(".setup-columns", `(() => {
    const columns = document.querySelector(".setup-columns");
    return [columns.children.length, getComputedStyle(columns).gridTemplateColumns.split(" ").length,
      columns.textContent.includes("Who can see this vault?")];
  })()`);
  assertEquals(setup, [1, 1, false]);
  await fillNativeInput(session, "#setup-login", setupAccount.login);
  await fillNativeInput(session, "#setup-password", setupAccount.password);
  await session.button("Finish setup", ".identity-setup");
  await session.poll("location.pathname === '/' && document.querySelector('#vault-landing-title')?.textContent === 'No vault access'");
  assertEquals(await session.read("#vault-landing-title", `(() => {
    const section = document.querySelector("#vault-landing-title").closest("section");
    return [section.querySelector("p").textContent,
      [...section.querySelectorAll("button")].map(button => button.textContent.trim()),
      document.querySelectorAll("nav [title='New note'],nav [title='All notes'],nav [title='Search']").length];
  })()`), ["You're signed in as alex. You can create a vault.", ["Account", "Create vault"], 0]);
  const initialVaults = await list(session);
  assertEquals(initialVaults.vaults, []);
  result.outcomes.push("account-only setup and zero-vault landing");

  for (const viewport of viewportCases) {
    await setViewport(session, viewport);
    await capture(session, artifacts, `${viewport.label}-no-vault-access`);
    await session.button("Create vault", 'section[aria-labelledby="vault-landing-title"]');
    await expectDialog(session, "Create a vault");
    await fillNativeInput(session, nameField, "house_projects");
    await capture(session, artifacts, `${viewport.label}-valid`);
    result.frames.push(await geometry(session, "valid", viewport));
    await fillNativeInput(session, nameField, "house-projects");
    await capture(session, artifacts, `${viewport.label}-invalid`);
    result.frames.push(await geometry(session, "invalid", viewport));
    await session.button("Cancel", dialog);
  }
  await setViewport(session, viewportCases[0]);
  const history = await session.evaluate("[history.length, history.state.position]");
  await session.button("Create vault", 'section[aria-labelledby="vault-landing-title"]');
  await fillNativeInput(session, nameField, "globnotes");
  await session.button("Create", dialog);
  await session.poll("location.pathname === '/' && !document.querySelector('.identity-dialog') && !!document.querySelector('nav button[title=\"New note\"]')");
  assertEquals(await session.evaluate("[history.length, history.state.position, document.querySelectorAll('[data-vault-suffix]').length]"),
    [...history, 0]);
  assertEquals((await list(session)).layout.mode, "root");
  result.outcomes.push("first vault replaces the root entry without adding history");

  const initial = "Seed note native bytes.";
  const edited = "Original vault edit saved before creating work.";
  const savedPath = `${root}/globnotes/Seed.md`;
  await newNote(session, "Seed", initial);
  assertEquals(await Deno.readTextFile(savedPath), initial);
  if (!await session.evaluate(`!!document.querySelector(${JSON.stringify(editor)})`)) {
    await session.button("Edit", ".content-column");
  }
  await sourceEditor(session);
  await replaceEditor(session, edited);
  await openCreationFromSettings(session);
  await fillNativeInput(session, nameField, "work");

  const traffic = observeCreationTraffic(session);
  try {
    await session.button("Create", dialog);
    await expectDialog(session, "Save Changes");
    await session.button("Cancel", top);
    await expectDialog(session, "Create a vault");
    assertEquals(await session.evaluate(`document.querySelector(${JSON.stringify(nameField)}).value`), "work");
    await noteText(session, edited);
    assertEquals(await Deno.readTextFile(savedPath), initial);
    assertEquals(traffic.events, []);
    await assertRejects(() => Deno.stat(`${root}/work`), Deno.errors.NotFound);

    await session.button("Create", dialog);
    await expectDialog(session, "Save Changes");
    result.openedWork = await saveAndOpenWork(session, savedPath, edited, traffic);
    assertEquals(result.openedWork, { href: url("/work/"), secure: false });
  } finally {
    traffic.stop();
  }
  assertEquals((await list(session)).layout.mode, "named");
  result.logo.push(await logo(session, "/work"));
  await session.goto(url("/globnotes/"));
  await session.poll(`document.querySelector('[data-vault-suffix]')?.textContent === '/globnotes'`);
  result.logo.push(await logo(session, "/globnotes"));
  result.outcomes.push("Cancel retains the draft; Save precedes create and the named logo uses the matched vault");

  await session.goto(url("/globnotes/Seed"));
  await session.poll(`document.querySelector('.toastui-editor-contents')?.textContent.includes(${JSON.stringify(edited)})`);
  await closeSidebar(session);
  await session.button("Edit", ".content-column");
  await sourceEditor(session);
  await replaceEditor(session, "Discard this change before inspecting family.");
  await Deno.mkdir(`${root}/family`);
  const kept = "Pre-existing family note bytes.";
  await Deno.writeTextFile(`${root}/family/Old.md`, kept);
  await openCreationFromSettings(session);
  await fillNativeInput(session, nameField, "family");
  await selectAccessLevel(session, levelField, "view");
  await session.button("Create", dialog);
  await expectDialog(session, "Save Changes");
  await session.button("Discard", top);
  await expectDialog(session, "Adopt an existing folder");
  assertEquals(await Deno.readTextFile(savedPath), edited);
  await assertRejects(() => Deno.stat(`${root}/family/.globnotes`), Deno.errors.NotFound);

  for (const viewport of viewportCases) {
    await setViewport(session, viewport);
    await capture(session, artifacts, `${viewport.label}-adoption`);
    result.frames.push(await geometry(session, "adoption", viewport));
  }
  await setViewport(session, viewportCases[0]);
  await session.button("Choose another name", dialog);
  await expectDialog(session, "Create a vault");
  assertEquals(await session.read([nameField, levelField], `[
    document.querySelector(${JSON.stringify(nameField)}).value,
    JSON.parse(document.querySelector(${JSON.stringify(levelField)}).value)
  ]`), ["family", "view"]);
  await session.button("Create", dialog);
  await expectDialog(session, "Adopt an existing folder");
  await session.button("Adopt existing folder", dialog);
  await session.poll("location.pathname === '/family/' && !document.querySelector('.identity-dialog')");
  await showSidebar(session);
  await session.click('aside a[href="/family/Old"]');
  await session.poll(`document.querySelector('.toastui-editor-contents')?.textContent.includes(${JSON.stringify(kept)})`);
  assertEquals(await Deno.readTextFile(`${root}/family/Old.md`), kept);
  const { vaults } = await list(session);
  assertEquals(vaults.map(({ name, capabilities }) => [name, capabilities.canManageVault]), [
    ["family", true], ["globnotes", true], ["work", true],
  ]);
  result.outcomes.push("Discard preserves disk bytes; an explicit adoption retains files and grants Admin");
  assertEquals(session.errors, []);
}

async function run() {
  const artifacts = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS") ??
    await Deno.makeTempDir({ prefix: "vault-creation-native-" });
  const result = { outcomes: [], frames: [], logo: [] };
  await Deno.mkdir(artifacts, { recursive: true });
  let primary;
  try {
    await fixtureScope(async scope => {
      const { value: root } = await scope.acquire(
        () => Deno.makeTempDir({ prefix: "vault-creation-native-" }),
        path => Deno.remove(path, { recursive: true }),
      );
      const { value: build } = await scope.admit(() => repositoryBuild(scope, { required: true }));
      const { value: server } = await scope.acquire(() => bootServer(
        { GLOBNOTES__VAULTS_BASEPATH: root },
        { ...applicationServer(), preserveVaultDeclarations: true, build },
      ), backend => backend.close());
      const { value: session } = await scope.acquire(
        () => nativeSession({ port: Number(Deno.env.get("CDP_PORT") ?? 9335) }),
        page => page.close(),
      );
      result.origin = server.baseUrl;
      await runWithNativeDiagnostics(() => exercise(session, server, root, artifacts, result), {
        screenshot: () => capture(session, artifacts, "failure"),
        state: async () => {
          const state = await session.evaluate(`({
            href: location.href, secure: isSecureContext, text: document.body.innerText,
            dialogs: [...document.querySelectorAll('[role=dialog]')].map(el => el.innerText)
          })`);
          await Deno.writeTextFile(`${artifacts}/failure.json`, JSON.stringify(state, null, 2));
        },
      }, (_error, failures) => { result.diagnosticFailures = failures; });
    });
  } catch (error) {
    primary = error;
    result.failure = String(error);
    throw error;
  } finally {
    await finalizeNativeCase({ error: primary, report: () => Deno.writeTextFile(
      `${artifacts}/result.json`, JSON.stringify(result, null, 2), { createNew: true },
    ) });
  }
}

if (import.meta.main) await run();
