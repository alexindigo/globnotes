// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { bootServer } from "../../../tests/helpers/boot.ts";
import { repositoryBuild } from "../../../tests/helpers/completed_build.ts";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { applicationServer } from "./http-origin.mjs";
import { fixtureScope } from "./fixture-ownership.mjs";
import { captureNativeDiagnostics } from "./harness-helpers.mjs";
import { nativeSession } from "./native-cdp-session.mjs";
import { finalizeNativeCase, runWithNativeDiagnostics } from "./native-case-finalization.mjs";
import { fillNativeInput, openNativeSettings, signInNative } from "./settings-access-native.mjs";
import { createSettingsRestartFixture } from "./settings-restart-fixture.mjs";
import { withNativeMutationReceipt } from "./native-mutation-receipt.mjs";

const prefix = "/notes";
const names = ["alpha", "beta"];
const plugin = "native-vault-probe";
const inventorySwitch = `[data-plugin-inventory-id="${plugin}"] [role="switch"]`;
const setting = "#settings-field-message";
const recovery = "[data-declarative-recovery]";
const top = '[data-modal-top="true"]';
const editor = ".content-column .cm-content[contenteditable=true]";
const sidebarClose = 'button[title="Close sidebar"]';
const path = name => `/${name}/Same`;
const notePatch = "notes/Same?file_refs=none";
const documentBytes = marker => `# Same\n\n${marker}\n\n![fixture](./asset.svg)`;
const asset = name => `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="${name === "alpha" ? "red" : "blue"}"/></svg>`;

async function seed(root) {
  for (const name of [...names, "secret"]) {
    await Deno.mkdir(`${root}/${name}`);
    await Deno.writeTextFile(`${root}/${name}/Same.md`, documentBytes(`${name}initialcanary`));
    await Deno.writeTextFile(`${root}/${name}/asset.svg`, asset(name));
  }
  const dir = `${root}/.globnotes/plugins/${plugin}`;
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(`${dir}/manifest.json`, JSON.stringify({
    id: plugin,
    name: "Native vault probe",
    runtime: { client: "app.js" },
    settings: [{
      id: "preferences", label: "Probe preferences",
      renderer: { kind: "declarative-v1", version: 1 },
      fields: [{ key: "message", label: "Vault message", type: "text", default: "unconfigured" }],
    }],
  }));
  await Deno.writeTextFile(`${dir}/app.js`, "export function activate() { /* Fixture asset */ }");
}

function urls(server) {
  const base = server.baseUrl + prefix;
  const page = route => base + route;
  function api(route, vault) {
    const target = new URL(page(`/_/api/${route}`));
    if (vault) target.searchParams.set("vault", vault);
    return target.href;
  }
  return { page, api };
}

async function request(url, token) {
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const body = response.headers.get("content-type")?.includes("application/json")
    ? await response.json() : await response.text();
  return [response.status, body];
}

async function json(url, token) {
  const [status, body] = await request(url, token);
  assertEquals(status, 200, JSON.stringify({ url, body }));
  return body;
}

async function viewer(session, name, marker) {
  const target = JSON.stringify(prefix + path(name));
  const rendered = await session.poll(`(() => {
    const shown = document.querySelector(".content-column .toastui-editor-contents");
    const image = shown?.querySelector("img");
    const suffix = document.querySelector("nav [data-vault-suffix]");
    if (location.pathname !== ${target} || shown?.getAttribute("aria-busy") === "true" ||
        !shown?.textContent.includes(${JSON.stringify(marker)}) || !image?.complete ||
        image.naturalWidth !== 8 || !suffix) return false;
    return { image: image.getAttribute("src"), suffix: suffix.textContent, secure: isSecureContext };
  })()`);
  assertEquals(rendered, { image: `${prefix}/${name}/asset.svg`, suffix: `/${name}`, secure: false });
}

async function source(session) {
  const shown = await session.evaluate(`!!document.querySelector(${JSON.stringify(editor)})`);
  if (!shown) {
    await session.button("Edit", ".content-column");
    if (!await session.evaluate(`!!document.querySelector(${JSON.stringify(editor)})`)) {
      await session.button("Source", ".content-column");
    }
  }
  await session.poll(`!!document.querySelector(${JSON.stringify(editor)})`);
}

async function typeNote(session, bytes) {
  await source(session);
  await session.click(editor);
  await session.key("a", { modifiers: 2, code: "KeyA", windowsVirtualKeyCode: 65 });
  await session.type(bytes);
  await session.poll(`(() => {
    const lines = [...document.querySelectorAll(${JSON.stringify(`${editor} .cm-line`)})];
    const activeLine = lines.findIndex(line => line.classList.contains("cm-activeLine")) + 1;
    return lines.map(line => line.textContent).join("\\n") === ${JSON.stringify(bytes)} &&
      activeLine > 0 && location.hash === "#source:L" + activeLine;
  })()`);
}

async function noteWrite(session, url, marker) {
  await typeNote(session, documentBytes(marker));
  await withNativeMutationReceipt(session, { method: "PATCH", url },
    () => session.button("Save", ".content-column"));
}

// There is no vault switcher in Piece 3. Use the existing native fixture
// pattern of adding a link to the real router; the browser owns back/forward
// and all guards, data fetches and renders still follow the product path.
async function fixtureRoute(session, route) {
  const href = JSON.stringify(route);
  await session.evaluate(`(() => {
    document.querySelector("#multi-vault-route")?.remove();
    const router = document.querySelector("#app").__vue_app__.config.globalProperties.$router;
    const link = document.createElement("a");
    link.id = "multi-vault-route";
    link.href = ${JSON.stringify(prefix + route)};
    link.textContent = "Fixture route";
    link.style.cssText = "position:fixed;bottom:0;left:0;z-index:40;padding:8px";
    link.onclick = event => { event.preventDefault(); router.push(${href}); };
    document.body.append(link);
    return true;
  })()`);
  await session.click("#multi-vault-route");
  await session.evaluate('document.querySelector("#multi-vault-route").remove()');
}

async function departure(session, step) {
  await session.evaluate(`history.${step}()`);
  await session.poll(`document.querySelector(${JSON.stringify(`${top} h2`)})?.textContent === "Save Changes"`);
}

async function observeBackRestore(session) {
  const original = await session.evaluate("[location.href, history.state.position]");
  await session.evaluate(`(() => {
    const positions = [];
    function observe() { positions.push(history.state.position); }
    window.vaultPop = { positions, close: () => removeEventListener("popstate", observe) };
    addEventListener("popstate", observe);
    history.back();
    return true;
  })()`);
  try {
    await session.poll(`window.vaultPop.positions.length >= 2 &&
      history.state.position === ${original[1]} && location.href === ${JSON.stringify(original[0])}`);
    assertEquals(await session.evaluate("window.vaultPop.positions"), [original[1] - 1, original[1]]);
  } finally {
    await session.evaluate("window.vaultPop.close(); delete window.vaultPop");
  }
}

async function armReply(session, method, url) {
  let paused, error;
  const stop = session.page.onEvent(({ method: event, params }) => {
    if (event !== "Fetch.requestPaused") return;
    if (params.request.url === url && params.request.method === method && !paused) {
      paused = params;
    } else {
      session.send("Fetch.continueRequest", { requestId: params.requestId }).catch(cause => { error ??= cause; });
    }
  });
  try {
    await session.send("Fetch.enable", { patterns: [{ urlPattern: url, requestStage: "Response" }] });
  } catch (error) {
    stop();
    throw error;
  }
  return {
    held: () => waitUntil(() => {
      if (error) throw error;
      return paused ? done(paused) : pending({ method, url });
    }, { label: `actual ${method} response intercepted for ${url}` }),
    async release(errorReason) {
      assert(paused, "No matching browser response was held");
      const { requestId } = paused;
      if (errorReason) await session.send("Fetch.failRequest", { requestId, errorReason });
      else await session.send("Fetch.continueRequest", { requestId });
    },
    close: () => finalizeNativeCase({ cleanup: [() => session.send("Fetch.disable"), stop] }),
  };
}

async function settings(session, expected) {
  await openNativeSettings(session, `plugin:${plugin}`, `plugin:${plugin}:preferences`);
  await session.poll(`document.querySelector(${JSON.stringify(setting)})?.value === ${JSON.stringify(expected)}`);
}

async function pluginSwitch(session, enabled, url) {
  await openNativeSettings(session, "core:plugins");
  const previous = await session.read(inventorySwitch,
    `document.querySelector(${JSON.stringify(inventorySwitch)}).getAttribute("aria-checked")`);
  assertEquals(previous, String(!enabled));
  await withNativeMutationReceipt(session, { method: "PUT", url }, () => session.click(inventorySwitch));
  await session.poll(`document.querySelector(${JSON.stringify(inventorySwitch)})?.getAttribute("aria-checked") === ${JSON.stringify(String(enabled))}`);
}

async function setPluginMessage(session, url, value) {
  await fillNativeInput(session, setting, value);
  await withNativeMutationReceipt(session, { method: "PUT", url },
    () => session.key("Enter", { code: "Enter", windowsVirtualKeyCode: 13 }));
}

async function closeSettings(session) {
  await session.click('[aria-label="Close settings"]');
  await settingsClosed(session);
}

async function settingsClosed(session) {
  await session.poll("!document.querySelector('#settings-modal-title')");
  const sidebarOpen = `!!document.querySelector(${JSON.stringify(sidebarClose)})?.getClientRects().length`;
  if (await session.evaluate(sidebarOpen)) {
    await session.click(sidebarClose);
    await session.poll(`!(${sidebarOpen})`);
  }
}

async function vaultSwitchRefused(session) {
  await session.poll(`document.querySelector(${JSON.stringify(`${top} h2`)})?.textContent === "The vault can't be switched yet"`);
  assertEquals(await session.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${top} button`)})].map(button => button.textContent.trim())`),
    ["Switch anyway", "Stay here", "Check again"]);
}

// Close is pressed while the reply to "Check current status" is held: it waits
// for that check and then closes by itself.
async function closeDuringCheck(session, url) {
  const check = await armReply(session, "GET", url);
  try {
    await session.button("Check current status", top);
    assertEquals((await check.held()).responseStatusCode, 200);
    assertEquals(await session.poll(`[...document.querySelectorAll(${JSON.stringify(`${recovery} button`)})]
      .map(button => [button.textContent.trim(), button.disabled])`), [["Checking...", true]]);
    await session.click('[aria-label="Close settings"]');
    assertEquals(await session.evaluate(`document.querySelector(${JSON.stringify(`${top} h2`)}).textContent`), "Settings");
    await check.release();
    await settingsClosed(session);
  } finally {
    await check.close();
  }
}

// No reply reaches the browser: Close says so and names the page. "Close
// anyway" sends nothing and the page still says so when it is opened again;
// "Check again" closes Settings once the server can be reached.
async function closeWhileUnreachable(session, url) {
  await settings(session, "alpha held setting");
  const lost = [];
  let error;
  const stop = session.page.onEvent(({ method, params }) => {
    if (method !== "Fetch.requestPaused") return;
    lost.push(params.request.method);
    session.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "ConnectionClosed" }).catch(cause => { error ??= cause; });
  });
  try {
    await session.send("Fetch.enable", { patterns: [{ urlPattern: url, requestStage: "Response" }] });
    await fillNativeInput(session, setting, "alpha unreachable setting");
    await session.key("Enter", { code: "Enter", windowsVirtualKeyCode: 13 });
    await session.poll(`!!document.querySelector(${JSON.stringify(recovery)})`);
    const notice = `(() => {
      const dialog = document.querySelector(${JSON.stringify(top)});
      return [dialog.querySelector("h2").textContent, dialog.textContent.includes("whether your change to Native vault probe was saved"),
        [...dialog.querySelectorAll("button")].map(button => button.textContent.trim())];
    })()`;
    const expected = ["Settings can't close yet", true, ["Close anyway", "Stay here", "Check again"]];
    const refused = async () => {
      await session.click('[aria-label="Close settings"]');
      await session.poll(`document.querySelector(${JSON.stringify(`${top} h2`)})?.textContent === ${JSON.stringify(expected[0])}`);
      assertEquals(await session.evaluate(notice), expected);
    };
    await refused();
    await session.button("Check again", top);
    await waitUntil(() => lost.length === 2 ? done() : pending(lost), { label: "the check was sent and its reply lost" });
    await session.poll(`[...document.querySelectorAll(${JSON.stringify(`${top} button`)})].some(button => button.textContent.trim() === "Check again" && !button.disabled)`);
    assertEquals(await session.evaluate(notice), expected);
    await session.button("Close anyway", top);
    await settingsClosed(session);
    await settings(session, "alpha unreachable setting");
    assertEquals(await session.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${recovery} button`)})].map(button => button.textContent.trim())`), ["Check current status"]);
    await refused();
    await session.button("Stay here", top);
    // Browser Back to the other vault asks the same way, and can go anyway.
    await session.evaluate("history.back()");
    await vaultSwitchRefused(session);
    await session.button("Switch anyway", top);
    await viewer(session, "beta", "betasavedcanary");
    assertEquals([lost, error], [["PUT", "GET"], undefined]);
  } finally {
    stop();
    await session.send("Fetch.disable");
  }
  await session.evaluate("history.forward()");
  await viewer(session, "alpha", "alpha held save");
  await settings(session, "alpha unreachable setting");
  await session.click('[aria-label="Close settings"]');
  await session.button("Check again", top);
  await settingsClosed(session);
}

async function verifySettingsBytes(root, name, message) {
  const state = `${root}/${name}/.globnotes`;
  const persisted = JSON.parse(await Deno.readTextFile(`${state}/plugin-data/${plugin}/settings.json`));
  assertEquals(persisted.values, { preferences: { message } });
}

async function checkRouting(session, url, token, result) {
  const { vaults } = await json(url.api("vaults"), token);
  assertEquals(vaults.map(({ name, status }) => [name, status]),
    [["alpha", "active"], ["beta", "active"]]);
  result.ids = vaults.map(({ id }) => id);
  assertNotEquals(...result.ids);
  const refusal = [404, { detail: "Not Found" }];
  assertEquals(await request(url.api("notes/Same", "secret"), token), refusal);
  assertEquals(await request(url.api("notes/Same", "nonexistent"), token), refusal);
  await session.goto(url.page("/secret/Same"));
  await session.poll(`!document.querySelector('.toastui-editor-contents') && !document.body.innerText.includes('secretinitialcanary')`);
  for (const name of names) {
    const marker = `${name}initialcanary`;
    await session.goto(url.page(path(name)));
    await viewer(session, name, marker);
    assertEquals(await request(url.page(`/${name}/asset.svg`), token), [200, asset(name)]);
    await session.goto(url.page(`/_/search?vault=${name}&term=${marker}`));
    const resultLink = `.content-column a[href="${prefix}${path(name)}"]`;
    await session.poll(`document.querySelector(${JSON.stringify(`${resultLink} > div > span`)})?.textContent.trim() === "Same"`);
    assertEquals(await session.evaluate(`[...document.querySelectorAll(".content-column a")]
      .filter(el => el.firstElementChild?.firstElementChild?.textContent.trim() === "Same")
      .map(el => el.getAttribute("href"))`),
      [`${prefix}${path(name)}`]);
    await session.click('button[title="New note"]');
    await session.poll(`location.pathname === ${JSON.stringify(prefix + "/_/new")} &&
      new URLSearchParams(location.search).get("vault") === ${JSON.stringify(name)} &&
      !!document.querySelector('input[placeholder="Title"]')`);
    // Settle the untitled editor through the app before leaving the document.
    await fixtureRoute(session, path(name));
    const leaving = await session.poll(`location.pathname === ${JSON.stringify(prefix + path(name))} ?
      "landed" : document.querySelector(${JSON.stringify(`${top} h2`)})?.textContent === "Save Changes" && "prompt"`);
    if (leaving === "prompt") await session.button("Discard", top);
    await viewer(session, name, marker);
  }
  result.outcomes.push("prefixed note, search, new and raw asset paths select the right vault; hidden probe matches absence");
}

async function configurePair(session, url, root, token, result) {
  const settingsApi = name => url.api(`plugin-host/${plugin}/settings/preferences`, name);
  for (const name of names) {
    await session.goto(url.page(path(name)));
    await viewer(session, name, `${name}initialcanary`);
    await noteWrite(session, url.api(notePatch, name), `${name}savedcanary`);
    assertEquals(await Deno.readTextFile(`${root}/${name}/Same.md`), documentBytes(`${name}savedcanary`));
    await session.goto(url.page(path(name)));
    await viewer(session, name, `${name}savedcanary`);
    await pluginSwitch(session, true, url.api(`plugin-host/${plugin}/enabled`, name));
    await settings(session, "unconfigured");
    await setPluginMessage(session, settingsApi(name), `${name} configuration`);
    await closeSettings(session);
    await verifySettingsBytes(root, name, `${name} configuration`);
    const { plugins } = await json(url.api("plugin-host", name), token);
    const entry = plugins.find(item => item.id === plugin);
    assertEquals(entry?.enabled, true);
    const script = `/_/plugins/${plugin}/app.js?vault=${name}&v=${entry.sourceGeneration}`;
    const [status, source] = await request(url.page(script), token);
    assertEquals([status, source], [200, "export function activate() { /* Fixture asset */ }"]);
    if (name === "alpha") {
      const other = await json(url.api("plugin-host", "beta"), token);
      assertEquals(other.plugins.find(item => item.id === plugin)?.enabled, false);
    }
  }
  result.outcomes.push("both real viewers save locally; enabling/configuring the shared plugin acts only on its chosen vault");
}

async function checkAfterRestart(session, url, root, token, result) {
  assertEquals((await json(url.api("vaults"), token)).vaults.map(({ id }) => id), result.ids);
  for (const name of names) {
    await session.goto(url.page(path(name)));
    await viewer(session, name, `${name}savedcanary`);
    await settings(session, `${name} configuration`);
    await closeSettings(session);
    await verifySettingsBytes(root, name, `${name} configuration`);
    assertEquals(await Deno.readTextFile(`${root}/${name}/Same.md`), documentBytes(`${name}savedcanary`));
  }
  assertEquals(await Deno.readTextFile(`${root}/secret/Same.md`), documentBytes("secretinitialcanary"));
  result.outcomes.push("backend restart retains IDs, note bytes and plugin settings; hidden note is untouched");
}

async function alphaFromBeta(session) {
  await fixtureRoute(session, `${path("alpha")}#source:L1`);
  await session.poll(`location.pathname === ${JSON.stringify(prefix + path("alpha"))} &&
    !!document.querySelector(${JSON.stringify(editor)})`);
}

async function dirtyHistory(session, root, result) {
  await alphaFromBeta(session);
  const before = await session.evaluate("[location.href, history.state.position]");
  const draft = documentBytes("alpha history saved");
  await typeNote(session, draft);
  await departure(session, "back");
  const settled = await session.evaluate("[location.pathname, history.state.position]");
  assertEquals(settled, [prefix + path("alpha"), before[1]]);
  const heldHref = await session.evaluate("location.href");
  await session.button("Cancel", top);
  await session.poll(`location.href === ${JSON.stringify(heldHref)} && !document.querySelector(${JSON.stringify(top)})`);
  assertEquals(await session.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${editor} .cm-line`)})]
    .map(el => el.textContent).join("\\n")`), draft);
  assertEquals(await Deno.readTextFile(`${root}/alpha/Same.md`), documentBytes("alphasavedcanary"));
  await departure(session, "back");
  await session.button("Save", top);
  await viewer(session, "beta", "betasavedcanary");
  assertEquals(await Deno.readTextFile(`${root}/alpha/Same.md`), draft);
  await session.evaluate("history.forward()");
  await session.poll(`location.pathname === ${JSON.stringify(prefix + path("alpha"))} &&
    !!document.querySelector(${JSON.stringify(editor)})`);
  await typeNote(session, documentBytes("alpha history discarded"));
  // The Source mode switch may create a same-note entry. Use its real history
  // positions to traverse directly back to the previous beta resource.
  await session.evaluate(`history.go(${before[1] - 1} - history.state.position)`);
  await session.poll(`document.querySelector(${JSON.stringify(`${top} h2`)})?.textContent === "Save Changes"`);
  await session.button("Discard", top);
  await viewer(session, "beta", "betasavedcanary");
  assertEquals(await Deno.readTextFile(`${root}/alpha/Same.md`), draft);
  assertEquals(await Deno.readTextFile(`${root}/beta/Same.md`), documentBytes("betasavedcanary"));
  result.outcomes.push("native Back Cancel retains URL and buffer, Back Save writes alpha, Forward and Discard leave beta intact");
}

async function uncertainHistory(session, url, root, result) {
  await alphaFromBeta(session);
  const newer = documentBytes("alpha held save");
  await typeNote(session, newer);
  const note = await armReply(session, "PATCH", url.api(notePatch, "alpha"));
  try {
    await session.button("Save", ".content-column");
    assertEquals((await note.held()).responseStatusCode, 200);
    assertEquals(await Deno.readTextFile(`${root}/alpha/Same.md`), newer);
    await observeBackRestore(session);
    await note.release();
    await viewer(session, "beta", "betasavedcanary");
  } finally {
    await note.close();
  }
  assertEquals(await Deno.readTextFile(`${root}/beta/Same.md`), documentBytes("betasavedcanary"));

  await fixtureRoute(session, path("alpha"));
  await viewer(session, "alpha", "alpha held save");
  await settings(session, "alpha configuration");
  const settingUrl = url.api(`plugin-host/${plugin}/settings/preferences`, "alpha");
  const response = await armReply(session, "PUT", settingUrl);
  try {
    await fillNativeInput(session, setting, "alpha held setting");
    await session.key("Enter", { code: "Enter", windowsVirtualKeyCode: 13 });
    assertEquals((await response.held()).responseStatusCode, 200);
    await verifySettingsBytes(root, "alpha", "alpha held setting");
    await observeBackRestore(session);
    await response.release("ConnectionClosed");
    // The Back that waited for this save now says why it can't happen.
    await vaultSwitchRefused(session);
    await session.button("Stay here", top);
    await session.poll(`[...document.querySelectorAll(${JSON.stringify(`${top} button`)})]
      .some(button => button.textContent.trim() === "Check current status" && !button.disabled)`);
    assertEquals(await session.evaluate(`[
      location.pathname, document.querySelector(${JSON.stringify(setting)}).value
    ]`), [prefix + path("alpha"), "alpha held setting"]);
  } finally {
    await response.close();
  }
  await closeDuringCheck(session, settingUrl);
  await closeWhileUnreachable(session, settingUrl);
  await verifySettingsBytes(root, "alpha", "alpha unreachable setting");
  await session.evaluate("history.back()");
  await viewer(session, "beta", "betasavedcanary");
  await settings(session, "beta configuration");
  await closeSettings(session);
  await verifySettingsBytes(root, "beta", "beta configuration");
  result.outcomes.push("held note acknowledgement settles before Back; uncertain settings require original-vault read-back before departure, which Close waits for or asks for");
}

async function lateRead(session, url, result) {
  const held = await armReply(session, "GET", url.api("render/Same", "alpha"));
  try {
    await session.evaluate("history.forward()");
    const response = await held.held();
    assertEquals(response.responseStatusCode, 200);
    await session.poll(`location.pathname === ${JSON.stringify(prefix + path("alpha"))}`);
    await session.evaluate("history.back()");
    await viewer(session, "beta", "betasavedcanary");
    await held.release();
    await viewer(session, "beta", "betasavedcanary");
    assert(!await session.evaluate(`document.querySelector('.toastui-editor-contents')?.textContent.includes("alpha held save")`));
  } finally {
    await held.close();
  }
  result.outcomes.push("late alpha render never repaints the active beta viewer");
}

async function exercise(session, server, root, result) {
  const url = urls(server);
  const { token } = await signInNative(session, { baseUrl: server.baseUrl }, {
    login: "alex", password: "native-vault-fixture-password",
  }, { prefix });
  await checkRouting(session, url, token, result);
  await configurePair(session, url, root, token, result);
  const oldPid = server.pid;
  const restart = await server.restart();
  assertEquals([restart.oldPid, restart.browserOrigin], [oldPid, server.baseUrl]);
  assertNotEquals(restart.newPid, oldPid);
  await checkAfterRestart(session, url, root, token, result);
  await dirtyHistory(session, root, result);
  await uncertainHistory(session, url, root, result);
  await lateRead(session, url, result);
  assertEquals(session.errors, []);
}

async function run() {
  const artifacts = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS") ??
    await Deno.makeTempDir({ prefix: "multi-vault-native-" });
  await Deno.mkdir(artifacts, { recursive: true });
  const result = { outcomes: [] };
  let primary;
  try {
    await fixtureScope(async scope => {
      const { value: root } = await scope.acquire(
        () => Deno.makeTempDir({ prefix: "multi-vault-native-" }),
        value => Deno.remove(value, { recursive: true }),
      );
      await seed(root);
      const { value: build } = await scope.admit(() => repositoryBuild(scope, { required: true }));
      const launch = () => bootServer({
        GLOBNOTES__VAULTS_BASEPATH: root,
        GLOBNOTES_ALPHA_PATH: `${root}/alpha`,
        GLOBNOTES_BETA_PATH: `${root}/beta`,
        GLOBNOTES_SECRET_PATH: `${root}/secret`,
        GLOBNOTES_ALPHA_ADMIN: "alex",
        GLOBNOTES_BETA_ADMIN: "alex",
        GLOBNOTES__ACCOUNTS_FIRST_LOGIN: "alex",
        GLOBNOTES__ACCOUNTS_FIRST_PASSWORD: "native-vault-fixture-password",
        GLOBNOTES__SERVER_PATHPREFIX: prefix,
        GLOBNOTES_ALPHA_PLUGINS_AUTOENABLE: "false",
        GLOBNOTES_BETA_PLUGINS_AUTOENABLE: "false",
      }, { ...applicationServer(), preserveVaultDeclarations: true, build });
      const { value: initialServer } = await scope.acquire(launch, backend => backend.close());
      const { value: server } = await scope.acquire(
        () => createSettingsRestartFixture({ initialServer, launch, directory: artifacts }),
        backend => backend.close(),
      );
      const { value: session } = await scope.acquire(
        () => nativeSession({ port: Number(Deno.env.get("CDP_PORT") ?? 9335) }),
        page => page.close(),
      );
      result.origin = server.baseUrl;
      await runWithNativeDiagnostics(() => exercise(session, server, root, result), {
        screenshot: () => captureNativeDiagnostics(session, { imagePaths: [`${artifacts}/failure.png`] }),
        state: async () => {
          const state = await session.evaluate("({href:location.href,secure:isSecureContext,text:document.body.innerText})");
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
