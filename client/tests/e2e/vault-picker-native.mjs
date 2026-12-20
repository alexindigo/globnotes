// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { createUuid } from "../../../shared/uuid.ts";
import { completePassword, request } from "../../../tests/helpers/account_server_fixture.ts";
import { bootServer, fixtureSignIn } from "../../../tests/helpers/boot.ts";
import { repositoryBuild } from "../../../tests/helpers/completed_build.ts";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { lastVaultStorageKey } from "../../vaultPreferenceScope.js";
import { fixtureScope } from "./fixture-ownership.mjs";
import { captureNativeDiagnostics } from "./harness-helpers.mjs";
import { applicationServer } from "./http-origin.mjs";
import { finalizeNativeCase, runWithNativeDiagnostics } from "./native-case-finalization.mjs";
import { nativeSession } from "./native-cdp-session.mjs";
import { createNoteResponseGate } from "./native-response-gate.mjs";
import { fillNativeInput, openNativeSettings, signInNative } from "./settings-access-native.mjs";

const alex = { login: "alex", password: "native-vault-fixture-password" };
const bob = { login: "bob", password: "native-public-fixture-password" };
const temporaryPassword = "temporary-public-fixture-password";
const home = "[data-home-vault-switcher]";
const picker = "section[aria-labelledby=vault-landing-title]";
const top = '[data-modal-top="true"]';
const switchMenu = '[role="menu"][aria-label="Switch vault"]';
const settingsMenu = '[role="menu"][aria-label="Manage vault settings"]';
const settingsTrigger = "[data-settings-vault-scope]";
const editor = ".content-column .cm-content[contenteditable=true]";
const initialNote = "# Welcome\n\nWelcome to work.";
const changedNote = "# Welcome\n\nSaved before changing vaults.";
const viewports = [
  { name: "desktop-light", width: 1280, height: 900, dark: false },
  { name: "desktop-dark", width: 1280, height: 900, dark: true },
  { name: "phone-light", width: 360, height: 640, dark: false },
];

async function fixtureRequest(server, route, token, method, body) {
  const result = await request(server, route, token, method, body);
  assertEquals(result.status, 200, `${method ?? "GET"} ${route}: ${JSON.stringify(result.body)}`);
  return result.body;
}

async function setAccess(server, token, vault, everybody, grants) {
  const route = `access?vault=${vault}`;
  const { revision, signature } = await fixtureRequest(server, route, token);
  const updateId = createUuid();
  const result = await fixtureRequest(server, route, token, "PUT", { revision, signature, everybody, grants, updateId });
  assertEquals([result.committed, result.updateId], [true, updateId]);
}

async function prepareServer(scope, root) {
  const names = ["archive", "hidden", "public_notes", "recipes", "work"];
  for (const name of names) {
    await Deno.mkdir(`${root}/${name}`);
    await Deno.writeTextFile(`${root}/${name}/Welcome.md`, name === "work" ? initialNote : `# Welcome\n\nWelcome to ${name}.`);
  }
  await Deno.mkdir(`${root}/state`);
  const build = (await scope.admit(() => repositoryBuild(scope, { required: true }))).value;
  const declarations = names.map(name => [`GLOBNOTES_${name.toUpperCase().replaceAll("_", "__")}_PATH`, `${root}/${name}`]);
  const launch = () => bootServer({
    ...Object.fromEntries(declarations),
    GLOBNOTES__VAULTS_BASEPATH: root,
    GLOBNOTES__METADATA_PATH: `${root}/state`,
    GLOBNOTES__ACCOUNTS_FIRST_LOGIN: alex.login,
    GLOBNOTES__ACCOUNTS_FIRST_PASSWORD: alex.password,
    GLOBNOTES_ARCHIVE_ADMIN: alex.login,
    GLOBNOTES_PUBLIC__NOTES_ADMIN: bob.login,
    GLOBNOTES_RECIPES_ADMIN: alex.login,
    GLOBNOTES_WORK_ADMIN: alex.login,
  }, { ...applicationServer(), preserveVaultDeclarations: true, build });
  const { value: first } = await scope.acquire(launch, server => server.close());
  const admin = await fixtureSignIn(first.baseUrl, alex);
  const { accountId } = await fixtureRequest(first, "auth-check", admin);
  const { revision, signature } = await fixtureRequest(first, "access?vault=work", admin);
  const operationId = createUuid();
  const created = await fixtureRequest(first, "accounts?vault=work", admin, "POST", {
    login: bob.login, temporaryPassword, level: "view", operationId, revision, signature,
  });
  assertEquals([created.committed, created.operationId], [true, operationId]);
  await completePassword(first, await fixtureSignIn(first.baseUrl, { ...bob, password: temporaryPassword }),
    temporaryPassword, bob.password, createUuid());
  await setAccess(first, await fixtureSignIn(first.baseUrl, bob), "public_notes", "view", { [accountId]: "edit" });
  await setAccess(first, admin, "archive", "none", { [accountId]: "admin" });
  await first.close();
  await Deno.rename(`${root}/archive`, `${root}/archive-unmounted`);
  return (await scope.acquire(launch, server => server.close())).value;
}

async function viewport(session, { width, height, dark }) {
  await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }],
  });
  await session.poll(`innerWidth === ${width} && innerHeight === ${height} && document.body.classList.contains("dark") === ${dark}`);
}

function near(a, b, description) {
  assert(Math.abs(a - b) <= 0.5, `${description}: ${a} vs ${b}`);
}

function centered(slot, icon) {
  near(slot.width, slot.height, "square icon slot");
  near(icon.left - slot.left, slot.right - icon.right, "icon horizontal insets");
  near(icon.top - slot.top, slot.bottom - icon.bottom, "icon vertical insets");
}

function contained(bounds, width, height) {
  assert(bounds.width > 0 && bounds.height > 0 && bounds.left >= 0 && bounds.top >= 0 &&
    bounds.right <= width + 0.5 && bounds.bottom <= height + 0.5, JSON.stringify({ bounds, width, height }));
}

async function pickerFacts(session) {
  return await session.read(`${picker} ul`, `(() => {
    const panel = document.querySelector(${JSON.stringify(picker)});
    const box = node => node.getBoundingClientRect().toJSON();
    return {
      title: panel.querySelector("h1").textContent,
      subtitle: panel.querySelector("header p")?.textContent ?? null,
      actions: [...panel.querySelectorAll(":scope > div > div button")].map(button => button.textContent.trim()),
      rows: [...panel.querySelectorAll("li > :first-child")].map(row => ({
        text: [...row.children].map(node => node.innerText.trim()).filter(Boolean),
        to: row.getAttribute("href"),
        disabled: row.matches(":disabled"),
        icons: [...row.querySelectorAll("svg")].map(icon => [box(icon.parentElement), box(icon)]),
        bounds: box(row),
      })),
      viewport: [innerWidth, innerHeight],
      overflow: document.documentElement.scrollWidth - innerWidth,
      secure: isSecureContext,
    };
  })()`);
}

async function capture(session, directory, name) {
  await captureNativeDiagnostics(session, { imagePaths: [`${directory}/${name}.png`] });
}

async function signedInPicker(session, directory, result) {
  for (const frame of viewports) {
    await viewport(session, frame);
    const facts = await pickerFacts(session);
    assertEquals([facts.title, facts.subtitle, facts.actions, facts.secure, facts.overflow],
      ["Vaults", "Signed in as alex.", ["Account", "Create vault"], false, 0]);
    assertEquals(facts.rows.map(({ text, to, disabled }) => [text, to, disabled]), [
      [["archive", frame.width === 360 ? "Unavailable" : "Storage unavailable"], null, true],
      [["public_notes", "Edit"], "/public_notes/", false],
      [["recipes", "Admin"], "/recipes/", false],
      [["work", "Admin"], "/work/", false],
    ]);
    for (const { bounds, icons } of facts.rows) {
      contained(bounds, ...facts.viewport);
      for (const [slot, icon] of icons) {
        near(slot.width, 32, "picker icon slot width");
        centered(slot, icon);
        near(slot.top - bounds.top, bounds.bottom - slot.bottom, "row icon insets");
      }
    }
    result.frames.push({ name: `picker-${frame.name}`, ...facts });
    await capture(session, directory, `picker-${frame.name}`);
  }
  await viewport(session, viewports[0]);
}

async function menuGeometry(session, trigger, menu, { slotWidth, dimmed = false, flushLeft = true }) {
  const facts = await session.read([trigger, menu], `(() => {
    const button = document.querySelector(${JSON.stringify(trigger)});
    const panel = document.querySelector(${JSON.stringify(menu)});
    const box = node => node.getBoundingClientRect().toJSON();
    const svg = button.querySelector("svg");
    return {
      trigger: box(button), slot: box(svg.parentElement), icon: box(svg), menu: box(panel),
      viewport: [innerWidth, innerHeight],
      color: getComputedStyle(button).color,
      overflow: document.documentElement.scrollWidth - innerWidth,
      menuOverflow: panel.scrollWidth - panel.clientWidth,
    };
  })()`);
  assertEquals([facts.overflow, facts.menuOverflow], [0, 0]);
  if (dimmed) assertEquals(facts.color, "rgba(156, 175, 191, 0.6)");
  contained(facts.menu, ...facts.viewport);
  near(facts.slot.width, slotWidth, "switcher icon slot width");
  centered(facts.slot, facts.icon);
  near(facts.slot.top - facts.trigger.top, facts.trigger.bottom - facts.slot.bottom, "trigger icon insets");
  if (flushLeft) near(facts.menu.left, facts.trigger.left, "menu aligned below its trigger");
  assert(facts.menu.top >= facts.trigger.bottom && facts.menu.left < facts.trigger.right && facts.menu.right > facts.trigger.left,
    JSON.stringify(facts));
  return facts;
}

async function homeRoute(session, name) {
  await session.poll(`location.pathname === ${JSON.stringify(`/${name}/`)} &&
    document.querySelector(${JSON.stringify(`${home} [data-vault-suffix]`)})?.textContent.trim() === ${JSON.stringify(`/${name}`)}`);
}

async function openAndRemember(session, server, name, key, id) {
  await session.click(`${picker} a[href="/${name}/"]`);
  await homeRoute(session, name);
  assertEquals(await session.evaluate(`localStorage.getItem(${JSON.stringify(key)})`), id);
  const before = await session.send("Page.getNavigationHistory");
  await session.goto(`${server.baseUrl}/`);
  await homeRoute(session, name);
  const after = await session.send("Page.getNavigationHistory");
  assertEquals(after.entries.slice(before.currentIndex + 1, after.currentIndex + 1).map(entry => entry.url),
    [`${server.baseUrl}/${name}/`], "The redirect must leave no intermediate root history entry");
}

async function assertFreshPicker(session, server, key) {
  await session.goto(`${server.baseUrl}/`);
  await session.poll(`location.pathname === "/" && document.querySelector("#vault-landing-title")?.textContent === "Vaults"`);
  assertEquals(await session.evaluate(`localStorage.getItem(${JSON.stringify(key)})`), null);
}

async function pickFromMenu(session, menu, name) {
  const rows = await session.read(menu, `[...document.querySelectorAll(${JSON.stringify(`${menu} [role=menuitem]`)})]
    .map(row => [row.firstElementChild.textContent, row.textContent.trim()])`);
  const row = rows.find(([label]) => label === name);
  assert(row, `No ${name} in ${JSON.stringify(rows)}`);
  await session.click(`${menu} [role=menuitem]`, { text: row[1] });
}

async function homeSwitcher(session, directory, result) {
  const trigger = `${home} [data-vault-switcher]`;
  const heroPosition = () => session.read(home, `getComputedStyle(document.querySelector(${JSON.stringify(home)})).position`);
  const desktopPosition = await heroPosition();
  assertEquals(desktopPosition, "absolute", "Home switcher position at 1280x900");
  await session.click(trigger);
  result.frames.push({ name: "home-switcher", position: desktopPosition,
    ...await menuGeometry(session, trigger, switchMenu, { slotWidth: 32, dimmed: true }) });
  await capture(session, directory, "home-switcher");
  await session.key("Escape");
  await viewport(session, viewports[2]);
  const compact = `${home} [data-vault-switcher-phone]`;
  const phonePosition = await heroPosition();
  assertEquals(phonePosition, "absolute", "Home switcher position at 360x640");
  await session.click(compact);
  result.frames.push({ name: "phone-home-switcher", position: phonePosition, ...await menuGeometry(session, compact, switchMenu, {
    slotWidth: 24, dimmed: true, flushLeft: false,
  }) });
  await capture(session, directory, "phone-home-switcher");
  await pickFromMenu(session, switchMenu, "All vaults");
  await session.poll(`location.pathname + location.search === "/?choose=1" &&
    document.querySelector("#vault-landing-title")?.textContent === "Vaults"`);
  await viewport(session, viewports[0]);
}

async function navbarDeparture(session, server, root, directory, result) {
  await session.goto(`${server.baseUrl}/work/Welcome#source:L1`);
  await session.poll(`!!document.querySelector(${JSON.stringify(editor)})`);
  await session.click(editor);
  await session.key("a", { modifiers: 2, code: "KeyA", windowsVirtualKeyCode: 65 });
  await session.type(changedNote);
  const edit = `[...document.querySelectorAll(${JSON.stringify(`${editor} .cm-line`)})].map(node => node.textContent).join("\\n")`;
  await session.poll(`${edit} === ${JSON.stringify(changedNote)}`);
  const trigger = "nav [data-vault-switcher]";
  const position = await session.read(trigger, `getComputedStyle(document.querySelector(${JSON.stringify(trigger)}).parentElement).position`);
  assertEquals(position, "relative", "Navbar switcher position at 1280x900");
  await session.click(trigger);
  result.frames.push({ name: "navbar-switcher", position,
    ...await menuGeometry(session, trigger, switchMenu, { slotWidth: 32, dimmed: true }) });
  await capture(session, directory, "navbar-switcher");
  await pickFromMenu(session, switchMenu, "recipes");
  await expectPrompt(session, "Save Changes");
  await session.button("Cancel", top);
  await session.poll(`location.pathname === "/work/Welcome" && !document.querySelector('${top}')`);
  assertEquals(await session.evaluate(edit), changedNote);
  const file = `${root}/work/Welcome.md`;
  assertEquals(await Deno.readTextFile(file), initialNote);

  await session.click(trigger);
  await pickFromMenu(session, switchMenu, "recipes");
  await expectPrompt(session, "Save Changes");
  const gate = await createNoteResponseGate(session, { methods: ["PATCH"] });
  let error;
  try {
    await session.button("Save", top);
    const response = await waitUntil(() => {
      if (gate.error) throw gate.error;
      return gate.responses.length ? done(gate.responses[0]) : pending({ sent: gate.records.length });
    }, { label: "original vault note write acknowledged by the backend" });
    assertEquals([response.path, response.backendStatus], ["/_/api/notes/Welcome", 200]);
    assertEquals(await Deno.readTextFile(file), changedNote);
    assertEquals(await session.evaluate("location.pathname"), "/work/Welcome");
    await response.release();
    await homeRoute(session, "recipes");
  } catch (cause) {
    error = cause;
    throw cause;
  } finally {
    await finalizeNativeCase({ error, cleanup: [gate.close] });
  }
}

async function expectPrompt(session, title) {
  await session.poll(`document.querySelector('${top} h2')?.textContent === ${JSON.stringify(title)}`);
}

async function settingsDeparture(session, directory, result) {
  await openNativeSettings(session, "core:branding");
  await fillNativeInput(session, "#brand-name", "Draft in recipes");
  await session.click(settingsTrigger);
  const rows = await session.read(settingsMenu, `[...document.querySelectorAll(${JSON.stringify(`${settingsMenu} [role=menuitem]`)})]
    .map(row => [row.children[0].textContent, row.children[1].textContent, row.getAttribute("aria-current")])`);
  assertEquals(rows, [["recipes", "Admin", "true"], ["work", "Admin", null]]);
  result.frames.push({ name: "settings-vault-scope", ...await menuGeometry(session, settingsTrigger, settingsMenu, { slotWidth: 28 }) });
  await capture(session, directory, "settings-vault-scope");
  await session.key("Escape");
  await session.poll(`!document.querySelector(${JSON.stringify(settingsMenu)})`);
  assertEquals(await session.evaluate(`[
    document.querySelector('${top} h2').textContent,
    document.querySelector('#brand-name').value,
    document.activeElement.matches(${JSON.stringify(settingsTrigger)})
  ]`), ["Settings", "Draft in recipes", true]);
  await session.click(settingsTrigger);
  await session.poll(`document.activeElement.matches(${JSON.stringify(`${settingsMenu} [role=menuitem]`)})`);
  await session.key("Tab", { windowsVirtualKeyCode: 9 });
  await session.poll(`!document.querySelector(${JSON.stringify(settingsMenu)})`);
  assertEquals(await session.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(settingsTrigger)})
    .closest('.settings-nav-group').querySelector('[data-settings-nav-id]')`), true, "Tab advances to the first vault settings page");
  await session.click(settingsTrigger);
  await pickFromMenu(session, settingsMenu, "work");
  await expectPrompt(session, "Unsaved changes");
  await session.button("Keep editing", top);
  await session.poll(`document.querySelector('${top} h2')?.textContent === "Settings"`);
  assertEquals(await session.evaluate("[location.pathname, document.querySelector('#brand-name').value]"), ["/recipes/", "Draft in recipes"]);
  await session.click(settingsTrigger);
  await pickFromMenu(session, settingsMenu, "work");
  await expectPrompt(session, "Unsaved changes");
  await session.button("Discard", top);
  await session.poll(`location.pathname === "/work/" &&
    document.querySelector('[data-settings-current-page="core:branding"]') &&
    document.querySelector(${JSON.stringify(settingsTrigger)})?.textContent.trim() === "work" &&
    document.querySelector("#brand-name")?.value === ""`);
}

async function exercise(session, guest, server, root, artifacts, result) {
  const { token, status } = await signInNative(session, server, alex);
  const list = await fixtureRequest(server, "vaults", token);
  const accountKey = lastVaultStorageKey("", status.accountId);
  const work = list.vaults.find(vault => vault.name === "work");
  const publicNotes = list.vaults.find(vault => vault.name === "public_notes");
  assert(work && publicNotes);
  await assertFreshPicker(session, server, accountKey);
  await signedInPicker(session, artifacts, result);
  await openAndRemember(session, server, "work", accountKey, work.id);
  result.outcomes.push("account picker, private and unavailable visibility, account last-vault memory and history replacement");

  await homeSwitcher(session, artifacts, result);
  result.outcomes.push("Home switcher on desktop and phone; All vaults overrides last-vault memory");
  await navbarDeparture(session, server, root, artifacts, result);
  result.outcomes.push("navbar Cancel preserves the draft, Save writes work before recipes commits");
  await settingsDeparture(session, artifacts, result);
  result.outcomes.push("Settings lists manageable vaults only, settles its draft, and reopens Branding in the chosen vault");

  const guestKey = lastVaultStorageKey("", null);
  await assertFreshPicker(guest, server, guestKey);
  const facts = await pickerFacts(guest);
  assertEquals([facts.title, facts.subtitle, facts.actions, facts.rows.map(row => row.text), facts.secure],
    ["Vaults", null, ["Sign in"], [["public_notes"]], false]);
  await capture(guest, artifacts, "guest-picker");
  await openAndRemember(guest, server, "public_notes", guestKey, publicNotes.id);
  result.outcomes.push("guest picker has only the public vault and Sign in; returning guest reopens it");
  assertEquals([session.errors, guest.errors], [[], []]);
}

async function run() {
  const artifacts = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS") ??
    await Deno.makeTempDir({ prefix: "vault-picker-native-" });
  const result = { outcomes: [], frames: [] };
  await Deno.mkdir(artifacts, { recursive: true });
  let error;
  try {
    await fixtureScope(async scope => {
      const { value: root } = await scope.acquire(() => Deno.makeTempDir({ prefix: "vault-picker-native-" }),
        path => Deno.remove(path, { recursive: true }));
      const server = await prepareServer(scope, root);
      const open = () => nativeSession({ port: Number(Deno.env.get("CDP_PORT") ?? 9335) });
      const { value: session } = await scope.acquire(open, page => page.close());
      const { value: guest } = await scope.acquire(open, page => page.close());
      result.origin = server.baseUrl;
      await runWithNativeDiagnostics(() => exercise(session, guest, server, root, artifacts, result), {
        state: async () => {
          const state = await session.evaluate("({ href: location.href, secure: isSecureContext, text: document.body.innerText })");
          await Deno.writeTextFile(`${artifacts}/failure.json`, JSON.stringify(state, null, 2));
        },
      }, (_error, failures) => { result.diagnosticFailures = failures; });
    });
  } catch (cause) {
    error = cause;
    result.failure = String(cause);
    throw cause;
  } finally {
    await finalizeNativeCase({ error, report: () => Deno.writeTextFile(
      `${artifacts}/result.json`, JSON.stringify(result, null, 2), { createNew: true },
    ) });
  }
}

if (import.meta.main) await run();
