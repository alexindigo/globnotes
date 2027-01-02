// SPDX-License-Identifier: LGPL-3.0-only
// Settings -> Plugins with plugins from a source: turning on and updating to
// versions that are on the server already. The source is a real git repository
// that counts its requests; "Two Admins" are two accounts in two browsers.
import { assert, assertEquals } from "@std/assert";
import { createUuid } from "../../../shared/uuid.ts";
import { completePassword, request } from "../../../tests/helpers/account_server_fixture.ts";
import { bootServer, fixtureSignIn } from "../../../tests/helpers/boot.ts";
import { repositoryBuild } from "../../../tests/helpers/completed_build.ts";
import { gitHttpServer } from "../../../tests/helpers/git_http_server.ts";
import { commitFiles, emptyRepository, repositoriesRoot } from "../../../tests/helpers/git_repositories.ts";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { fixtureScope } from "./fixture-ownership.mjs";
import { captureNativeDiagnostics } from "./harness-helpers.mjs";
import { applicationServer } from "./http-origin.mjs";
import { finalizeNativeCase, runWithNativeDiagnostics } from "./native-case-finalization.mjs";
import { nativeSession } from "./native-cdp-session.mjs";
import { parseFixtureArguments } from "./native-fixture-cases.mjs";
import { openNativeSettings, signInNative } from "./settings-access-native.mjs";

const alex = { login: "alex", password: "native-vault-fixture-password" };
const sam = { login: "sam", password: "native-second-fixture-password" };
const JOURNAL = "daily-journal", DRAW = "excalidraw", CARDS = "recipe-cards", LONG = "household-recipes", MARK = "globnotes-mark";
const [METEO, GEO] = ["api.open-meteo.com", "geocoding.open-meteo.com"];
const [DRAWING, LIBRARIES, FONTS] = ["excalidraw.com", "libraries.excalidraw.com", "fonts.example.org"];
const top = '[data-modal-top="true"]';
const row = id => `[data-plugin-inventory-id="${id}"]`;
const offer = id => `${row(id)} .plugin-row-offer button`;
const turnOnButton = `${row(JOURNAL)} .plugin-row-toggle-lane button`;
const toggle = id => `${row(id)} [role="switch"]`;
const tick = host => `[data-plugin-review-tick="host:${host}"]`;
const confirm = "[data-plugin-review-confirm]";
const note = "[data-plugin-review-note]";
const stepNotice = id => `${row(id)} [data-plugin-step-notice]`;
const again = "This is how it is now. Please check it again.";
const later = "If the server was still saving, this changes by itself.";
const text = selector => `document.querySelector(${JSON.stringify(selector)})?.textContent.trim()`;
const gone = selector => `!document.querySelector(${JSON.stringify(selector)})`;

// --- The source and the server ---------------------------------------------

const service = "export function activate() {}\n";
const plugin = (id, manifest, files = {}) => ({ id, version: manifest.version, files: Object.fromEntries(
  Object.entries({ "manifest.json": JSON.stringify({ id, license: "MIT", runtime: { server: "service.js" }, ...manifest }), "service.js": service, ...files }).map(([name, content]) => [`${id}/${name}`, content])) });
const journal = plugin(JOURNAL, { name: "Daily journal", version: "1.1.0", hooks: ["on-save"],
  capabilities: { network: [METEO, GEO], imports: false, read: ["Journal"], write: ["Journal"] } }, { "styles.css": ".daily-journal { color: inherit; }\n" });
const drawings = (version, network, more = {}, files = {}) => plugin(DRAW, { name: "Excalidraw drawings", version, ...more,
  capabilities: { network, imports: false, read: ["vault"], write: ["Drawings", ...more.hooks ? ["Images"] : []] } }, { "client.js": "export default () => [];\n", ...files });
const DRAW_OLD = drawings("1.2.0", [LIBRARIES, FONTS]);
const DRAW_NEW = drawings("1.3.0", [LIBRARIES, DRAWING], { hooks: ["pre-rename", "pre-delete"] }, { "styles.css": ".excalidraw { color: inherit; }\n" });
const cardsAt = version => plugin(CARDS, { name: "Recipe cards", version, capabilities: { network: false, imports: false, read: ["vault"], write: [] },
  settings: [{ id: "cards", label: "Cards", renderer: { kind: "declarative-v1", version: 1 }, fields: [{ key: "photos", label: "Show photos", type: "toggle", default: true }] }] });
const cards = cardsAt("2.0.1");
// The longest name, with both labels that share its line.
const long = plugin(LONG, { name: "Household recipe collection", version: "1.0.0", runtime: { server: "service.js", client: "app.js" }, capabilities: { network: false, imports: false, read: ["vault"], write: [] },
  settings: [{ id: "main", label: "Main", renderer: { kind: "declarative-v1", version: 1 }, fields: [{ key: "photos", label: "Show photos", type: "toggle", default: true }] }] }, { "app.js": service });
const described = { [LONG]: ["Household recipe collection", "Shows all recipes."], [JOURNAL]: ["Daily journal", "Starts a new note for each day, with the weather."], [DRAW]: ["Excalidraw drawings", "Opens and edits drawings stored beside your notes."], [CARDS]: ["Recipe cards", "Shows recipes as cards."] };
const repository = plugins => ({ "registry.json": JSON.stringify({ version: 1, plugins: plugins.map(({ id, version }) => ({ id, version, name: described[id][0], author: "globnotes", description: described[id][1] })) }),
  ...Object.assign({}, ...plugins.map(({ files }) => files)) });

async function boot(scope, sources) {
  const { value: root } = await scope.acquire(() => Deno.makeTempDir({ prefix: "plugin-sources-native-" }), path => Deno.remove(path, { recursive: true }));
  const env = { GLOBNOTES__VAULTS_BASEPATH: root, GLOBNOTES__METADATA_PATH: `${root}/state`, GLOBNOTES__ACCOUNTS_FIRST_LOGIN: alex.login, GLOBNOTES__ACCOUNTS_FIRST_PASSWORD: alex.password, ...sources };
  for (const name of ["family", "work"]) {
    await Deno.mkdir(`${root}/${name}`);
    await Deno.writeTextFile(`${root}/${name}/Garden plan.md`, "Tomatoes along the south wall, beans behind them.\n");
    env[`GLOBNOTES_${name.toUpperCase()}_PATH`] = `${root}/${name}`;
    env[`GLOBNOTES_${name.toUpperCase()}_ADMIN`] = alex.login;
  }
  const build = (await scope.admit(() => repositoryBuild(scope, { required: true }))).value;
  const { value: server } = await scope.acquire(() => bootServer(env, { ...applicationServer(), preserveVaultDeclarations: true, build }), server => server.close());
  return Object.assign(server, { versions: `${root}/state/_` });
}

/** The server's API as one account. */
function api(server, token) {
  const call = async (route, vault, body, method = body ? "POST" : "GET") => {
    const reply = await request(server, `${route}?vault=${vault}`, token, method, body);
    assertEquals(reply.status, 200, JSON.stringify({ route, reply }));
    return reply.body;
  };
  const catalog = vault => call("plugin-host", vault);
  const find = async (vault, id) => (await catalog(vault)).plugins.find(plugin => plugin.id === id);
  return { call, catalog, find,
    /** What the server code may reach now. */
    async reach(vault, id) { return (await find(vault, id)).permissions.effectiveNetwork.map(({ authority }) => authority); },
    async setEnabled(vault, id, enabled) {
      const { policy: { revision, signature } } = await catalog(vault);
      await call(`plugin-host/${id}/enabled`, vault, { enabled, revision, signature }, "PUT");
    },
    async store(vault, source, id) {
      const { commit } = await call("plugin-sources/browse", vault, { source });
      const { expected, shown } = await call("plugin-sources/review", vault, { source, commit, id });
      return await call("plugin-sources/install", vault, { source, commit, id, expected, accepted: null, allow: { network: [], imports: [] }, shown });
    },
    async accept(vault, id, fingerprint, ...hosts) {
      const { policy, shown } = await call("plugin-sources/review", vault, { id, fingerprint });
      const allow = { network: hosts.map(authority => ({ type: "host", authority })), imports: [] };
      assertEquals((await call("plugin-sources/accept", vault, { id, fingerprint, ...policy, allow, shown })).accepted, true);
    },
  };
}

/** Everything of the mock: two sources, one plugin that waits, one update, one
 * plugin with settings. The family vault runs the older drawings. */
async function prepare(scope) {
  const root = await repositoriesRoot(scope), directories = {};
  for (const name of ["official", "homelab"]) directories[name] = await emptyRepository(root, `${name}.git`);
  await commitFiles(directories.official, repository([journal, DRAW_OLD]));
  await commitFiles(directories.homelab, repository([cards, long]));
  const git = await gitHttpServer(scope, root);
  const server = await boot(scope, { GLOBNOTES__PLUGINS_ALLOWEDSOURCES: "official,homelab",
    ...Object.fromEntries(Object.keys(directories).map(name => [`GLOBNOTES__PLUGINS_SOURCES_${name.toUpperCase()}_URL`, git.url(`${name}.git`)])) });
  const admin = api(server, await fixtureSignIn(server.baseUrl, alex));
  await admin.store("family", "official", JOURNAL);
  const old = await admin.store("family", "official", DRAW);
  await admin.accept("family", DRAW, old.fingerprint, LIBRARIES, FONTS);
  await admin.accept("family", CARDS, (await admin.store("family", "homelab", CARDS)).fingerprint);
  await commitFiles(directories.official, repository([journal, DRAW_NEW]));
  await admin.store("work", "official", DRAW);
  return { server, git, admin, directories };
}

async function secondAdmin({ server, admin }) {
  const { revision, signature } = await admin.call("access", "family"), temporaryPassword = "temporary-second-fixture-password";
  await admin.call("accounts", "family", { login: sam.login, temporaryPassword, level: "admin", operationId: createUuid(), revision, signature });
  await completePassword(server, await fixtureSignIn(server.baseUrl, { ...sam, password: temporaryPassword }), temporaryPassword, sam.password, createUuid());
}

// --- The page --------------------------------------------------------------

async function browser({ scope, sessions, server }, person) {
  const { value: session } = await scope.acquire(() => nativeSession({ port: Number(Deno.env.get("CDP_PORT") ?? 9335) }), page => page.close());
  sessions.push(session);
  await signInNative(session, server, person);
  await openVault(session, server, "family");
  return session;
}
async function openVault(session, server, vault) {
  await session.goto(`${server.baseUrl}/${vault}/Garden%20plan`);
  await session.poll(`${text(".toast-viewer")}?.includes("Tomatoes")`);
  await openNativeSettings(session, "core:plugins");
  await session.poll(`!!document.querySelector(${JSON.stringify(row(MARK))})`);
}
async function openReview(session, button, title) {
  await session.click(button);
  await reviewShown(session, title);
}
const reviewShown = (session, title) => session.poll(`${text(`${top} h2`)} === ${JSON.stringify(title)}`);
const said = (session, id, expected) => session.poll(`${text(`${stepNotice(id)}`)} === ${JSON.stringify(expected)}`);
const dialogGone = session => session.poll(gone(confirm));
/** Groups and lines as the dialog shows them, with the state of each tick. */
const dialog = session => session.evaluate(`[...document.querySelectorAll('${top} .settings-section')].map(group => [group.querySelector("h3").textContent,
  ...[...group.querySelectorAll("li")].map(line => [line.firstElementChild.textContent, line.querySelector("input")?.checked ?? null])])`);
const pageGroups = session => session.evaluate(`[...document.querySelectorAll("[data-plugin-group]")].map(group => [group.querySelector("h3")?.textContent ?? null,
  [...group.querySelectorAll(".plugin-row-name")].map(name => name.textContent)])`);
const focused = session => session.evaluate(`(() => { const one = document.activeElement; return [one.closest("[data-plugin-inventory-id]")?.dataset.pluginInventoryId ?? null, one.getAttribute("role") ?? one.textContent.trim(), !!one.closest('${top}')]; })()`);
const KEYS = { Enter: ["Enter", 13, "\r"], " ": ["Space", 32, " "], Tab: ["Tab", 9], Escape: ["Escape", 27] };
/** With its text: that is what presses a button or a tick. */
async function press(session, key) {
  const [code, windowsVirtualKeyCode, text] = KEYS[key];
  await session.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code, windowsVirtualKeyCode, ...text ? { text } : {} });
  await session.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
}
async function tabTo(session, selector) {
  for (let presses = 0; presses < 20; presses++) {
    if (await session.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`)) return;
    await press(session, "Tab");
  }
  throw Error(`Tab never reached ${selector}`);
}
/** Name and description as a screen reader gets them. */
async function accessible(session, selector) {
  const { root } = await session.send("DOM.getDocument"), { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector });
  const { nodes: [node] } = await session.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false });
  return [node.role.value, node.name.value, node.description?.value ?? ""];
}

/** Ends requests in the browser: `before` the server got them, or after it
 * answered. */
async function interrupt(session, path, { before = false } = {}) {
  const seen = [];
  let error;
  const stop = session.page.onEvent(({ method, params }) => {
    if (method !== "Fetch.requestPaused") return;
    seen.push(params.request.method);
    session.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "ConnectionClosed" }).catch(cause => { error ??= cause; });
  });
  await session.send("Fetch.enable", { patterns: [].concat(path).map(one => ({ urlPattern: `*/_/api/${one}?vault=*`, requestStage: before ? "Request" : "Response" })) });
  return { seen, reached: count => waitUntil(() => seen.length >= count ? done() : pending(seen), { label: `${count} interrupted requests` }),
    async close() { stop(); await session.send("Fetch.disable"); if (error) throw error; } };
}

// --- Turn on, update, switch, and no request to the source -------------------

async function turnOn(f) {
  const { server, git, admin, result } = f, session = await browser(f, alex), before = git.requests.length, events = [];
  session.page.onEvent(({ method, params }) => { if (method === "Network.requestWillBeSent" && params.request.url.includes("/plugin-host/events")) events.push(params.requestId); });
  const [placed] = await pageGroups(session);
  assertEquals(placed, ["Installed from sources", ["Daily journal", "Excalidraw drawings", "Recipe cards"]]);
  assertEquals(await session.evaluate(`[${[JOURNAL, DRAW, CARDS].map(id => text(`${row(id)} .plugin-row-origin`))}, ${text(`${row(JOURNAL)} .plugin-row-offer`)}, ${text("[data-plugin-sources] .setting-row-help")}]`),
    ["Version 1.1.0 from Official", "Version 1.2.0 from Official", "Version 2.0.1 from Homelab", "Installed, but not used in this vault yet.", "Official and Homelab. Set by the server configuration."]);

  // With the keyboard only: open, cancel, open, tick, confirm.
  assertEquals(await accessible(session, turnOnButton), ["button", "Turn on Daily journal", ""]);
  await session.evaluate(`document.querySelector(${JSON.stringify(row(JOURNAL))}).scrollIntoView(); document.querySelector('[aria-labelledby].toggle-control').focus()`);
  await tabTo(session, turnOnButton); await press(session, "Enter"); await reviewShown(session, "Turn on plugin");
  assertEquals((await focused(session))[2], true);
  await press(session, "Escape"); await session.poll(gone(confirm));
  await session.poll(`document.activeElement === document.querySelector(${JSON.stringify(turnOnButton)})`);
  assertEquals((await admin.catalog("family")).notAccepted.map(({ id }) => id), [JOURNAL]);
  await press(session, "Enter"); await reviewShown(session, "Turn on plugin");
  assertEquals(await dialog(session), [["What it can do", ["Read files in the Journal folder", null], ["Create, change and delete files in the Journal folder", null], ["See the names and times of changed files", null],
    [`Connect to ${METEO}`, false], [`Connect to ${GEO}`, false], ["Change how globnotes looks", null], ["Run on the server", null]]]);
  assertEquals(await accessible(session, tick(METEO)), ["checkbox", `Allow this connection, Connect to ${METEO}`, "If you leave it unticked, the connection stays blocked."]);
  await tabTo(session, tick(METEO)); await press(session, " "); await session.poll(`document.querySelector(${JSON.stringify(tick(METEO))}).checked`);
  await tabTo(session, confirm); await press(session, "Enter");
  await said(session, JOURNAL, "The plugin is on."); await dialogGone(session);
  await session.poll(`document.activeElement === document.querySelector(${JSON.stringify(toggle(JOURNAL))})`);
  assertEquals([await admin.reach("family", JOURNAL), (await admin.find("family", JOURNAL)).enabled, await session.evaluate(`document.querySelector(${JSON.stringify(toggle(JOURNAL))}).getAttribute("aria-checked")`)], [[METEO], true, "true"]);
  assertEquals((await admin.catalog("work")).notAccepted.map(({ id }) => id), [JOURNAL, DRAW, CARDS]);
  result.outcomes.push("keyboard only: turned on after its review, with exactly the ticked address of two; the other vault did not change");

  await openReview(session, offer(DRAW), "Review update");
  assertEquals(await dialog(session), [
    ["New access in 1.3.0", ["Create, change and delete files in the Images folder", null], ["Stop a note from being renamed or deleted", null], [`Connect to ${DRAWING}`, false], ["Change how globnotes looks", null]],
    ["Same access as in 1.2.0", ["Read everything in this vault", null], ["Create, change and delete files in the Drawings folder", null], [`Connect to ${LIBRARIES}`, true], ["Run in the browser", null], ["Run on the server", null]],
    ["No longer allowed", [`Connect to ${FONTS}`, null]]]);
  await session.click(confirm); await said(session, DRAW, "This vault uses 1.3.0 now.");
  const updated = await admin.find("family", DRAW);
  assertEquals([updated.source.version, updated.enabled, await admin.reach("family", DRAW), await session.evaluate(gone(offer(DRAW)))], ["1.3.0", true, [LIBRARIES], true]);
  result.outcomes.push("updated to a version that another vault brought, and only the address that stayed ticked works");

  for (const enabled of [false, true]) {
    await session.click(toggle(DRAW));
    await session.poll(`document.querySelector(${JSON.stringify(toggle(DRAW))})?.getAttribute("aria-checked") === "${enabled}"`);
    assertEquals([await session.evaluate(gone(confirm)), (await admin.find("family", DRAW)).source.version], [true, "1.3.0"]);
  }
  result.outcomes.push("turned off and on with the switch: same version, no review");

  const streams = events.length;
  // The page lets go of its connections and comes back, as after a suspended tab.
  await session.evaluate('dispatchEvent(new Event("pagehide")); dispatchEvent(new Event("pageshow"))');
  await waitUntil(() => events.length > streams ? done() : pending(events.length), { label: "the page connected to the events again" });
  await admin.setEnabled("family", MARK, false);
  await session.poll(`document.querySelector(${JSON.stringify(toggle(MARK))})?.getAttribute("aria-checked") === "false"`);
  await openVault(session, server, "work"); await openVault(session, server, "family");
  assertEquals(git.requests.slice(before), []);
  result.outcomes.push("no request to a source: Settings, Plugins, two vaults, an event, a new connection, turning on, updating");
  return session;
}

// --- Two Admins --------------------------------------------------------------

async function twoAdmins(f) {
  const { admin, result } = f;
  await secondAdmin(f);
  const first = await browser(f, alex), second = await browser(f, sam);
  const host = `${row(DRAW)} [data-permission-kind="network"][data-permission-scope="host:${LIBRARIES}"]`;
  const state = async () => { const { policy, plugins } = await admin.catalog("family"), { source, permissions } = plugins.find(({ id }) => id === DRAW); return [policy.revision, source.version, permissions.revision, permissions.approvedNetwork]; };
  const decide = async allowed => {
    await second.click(`${host} button`);
    await waitUntil(async () => (await admin.reach("family", DRAW)).includes(LIBRARIES) === allowed ? done() : pending(), { label: `the other Admin set the address to ${allowed}` });
  };
  await second.click(`${row(DRAW)} button[aria-expanded]`); await second.poll(`!!document.querySelector(${JSON.stringify(`${host} button`)})`);

  const changed = `This plugin's connections were changed meanwhile. ${again}`;
  for (const allowed of [false, true]) {
    await openReview(first, offer(DRAW), "Review update");
    assertEquals(await first.evaluate(`document.querySelector(${JSON.stringify(tick(LIBRARIES))}).checked`), !allowed);
    await decide(allowed); const before = await state();
    await first.click(confirm); await first.poll(`${text(note)} === ${JSON.stringify(changed)}`);
    assertEquals([await first.evaluate(`[document.querySelector(${JSON.stringify(tick(LIBRARIES))}).checked, document.activeElement === document.querySelector('${note}')]`), await state()], [[allowed, true], before]);
    if (allowed) break;
    await first.button("Keep 1.2.0", top); await dialogGone(first);
  }
  await first.click(confirm); await said(first, DRAW, "This vault uses 1.3.0 now.");
  assertEquals(await admin.reach("family", DRAW), [LIBRARIES]);
  result.outcomes.push("an address blocked or allowed by the other Admin meanwhile: nothing written, the new state with its note, then accepted");

  // The other page follows by itself.
  await second.poll(`${text(`${row(DRAW)} .plugin-row-origin`)} === "Version 1.3.0 from Official"`);
  await openReview(first, turnOnButton, "Turn on plugin"); await first.click(tick(GEO));
  await second.click(toggle(MARK)); await second.poll(`document.querySelector(${JSON.stringify(toggle(MARK))})?.getAttribute("aria-checked") === "false"`);
  await first.click(confirm); await first.poll(`${text(note)} === ${JSON.stringify(`Plugins in this vault were changed meanwhile. ${again}`)}`);
  assertEquals([(await admin.catalog("family")).notAccepted.map(({ id }) => id), await first.evaluate(`document.querySelector(${JSON.stringify(tick(GEO))}).checked`)], [[JOURNAL], false]);
  await first.click(tick(GEO)); await first.click(confirm); await said(first, JOURNAL, "The plugin is on.");
  assertEquals([await admin.reach("family", JOURNAL), (await admin.find("family", MARK)).enabled], [[GEO], false]);
  result.outcomes.push("an unrelated switch of the other Admin meanwhile: asked again, then accepted; both changes stay");
  return first;
}

// --- Lost replies --------------------------------------------------------------

const lost = name => `The connection was lost. It is not known whether your change to ${name} was saved.`;
async function lostReply(f) {
  const { admin, result } = f, session = await browser(f, alex), accept = "plugin-sources/accept";
  const shown = `${stepNotice(JOURNAL)} [role=alert]`, check = `${stepNotice(JOURNAL)} button`;
  const sendAndLose = async (button, title, options) => {
    await openReview(session, button, title); const wire = await interrupt(session, accept, options);
    await session.click(confirm); await wire.reached(1); return wire;
  };
  let wire = await sendAndLose(turnOnButton, "Turn on plugin", { before: true });
  await said(session, JOURNAL, `The plugin is not on. ${later}`); await wire.close();
  assertEquals([wire.seen, (await admin.catalog("family")).notAccepted.map(({ id }) => id), await session.evaluate(`!!document.querySelector(${JSON.stringify(turnOnButton)})`)], [["POST"], [JOURNAL], true]);
  result.outcomes.push("a connection lost before the server got the request: checked by itself, the plugin is not on");

  wire = await sendAndLose(offer(DRAW), "Review update", {});
  await said(session, DRAW, "This vault uses 1.3.0 now."); await wire.close();
  assertEquals([wire.seen, (await admin.find("family", DRAW)).source.version], [["POST"], "1.3.0"]);
  result.outcomes.push("a reply lost after the server finished: checked by itself, the version is used");

  // The server can't be reached at all: nothing else is offered, and leaving asks.
  await openReview(session, turnOnButton, "Turn on plugin"); await session.click(tick(METEO));
  wire = await interrupt(session, [accept, "plugin-host"], {});
  await session.click(confirm); await wire.reached(2);
  await session.poll(`${text(shown)} === ${JSON.stringify(lost("Daily journal"))} && ${text(check)} === "Check current status"`);
  assertEquals(await session.evaluate(`[${gone(turnOnButton)}, ${gone(confirm)}, document.activeElement === document.querySelector(${JSON.stringify(check)})]`), [true, true, true]);
  await session.click(check); await wire.reached(3); await session.poll(`${text(check)} === "Check current status"`);
  await session.click('[aria-label="Close settings"]'); await reviewShown(session, "Settings can't close yet");
  const writes = wire.seen.filter(method => method === "POST").length;
  await session.button("Close anyway", top); await session.poll(gone("#settings-modal-title"));
  await openNativeSettings(session, "core:plugins"); await session.poll(`${text(shown)} === ${JSON.stringify(lost("Daily journal"))}`);
  assertEquals([writes, wire.seen.filter(method => method === "POST").length], [1, 1]);
  await wire.close(); await session.click(check); await said(session, JOURNAL, "The plugin is on.");
  assertEquals(await admin.reach("family", JOURNAL), [METEO]);
  result.outcomes.push("with the server gone it stays unknown, also after Close anyway, until Check current status is answered");
  return session;
}

// --- Automatic updates -----------------------------------------------------------

async function autoUpdate(f) {
  const { scope, git, admin, directories, result } = f, session = await browser(f, alex);
  const policy = async vault => { const { effectiveAutoUpdate, autoUpdateSource } = (await admin.catalog(vault)).policy; return [effectiveAutoUpdate, autoUpdateSource]; };
  const control = '[data-plugin-policy="auto-update"] [role="switch"]', origin = id => text(`${row(id)} .plugin-row-origin`);
  const shows = on => session.poll(`document.querySelector(${JSON.stringify(control)})?.getAttribute("aria-checked") === "${on}"`);
  /** A newer version that may do nothing new, brought by the other vault. */
  const bring = async version => { await commitFiles(directories.homelab, repository([cardsAt(version), long])); await admin.store("work", "homelab", CARDS); };
  const offered = (id, version, present) => session.poll(`${text(`${row(id)} .plugin-row-offer`)}?.startsWith("Version ${version} is available. This vault keeps ${present} ")`);

  await shows(false);
  assertEquals([await policy("family"), await session.evaluate('[...document.querySelectorAll("[data-plugin-inventory] > .setting-row .setting-row-label, [data-plugin-sources] .setting-row-label")].map(label => label.textContent.trim())')],
    [[false, "default"], ["Turn on new plugins automatically", "Update plugins automatically", "Plugin sources"]]);
  assertEquals(await accessible(session, control), ["switch", "Update plugins automatically",
    "When on, globnotes checks the sources of this vault's plugins once a day and installs newer versions. An update that wants more access waits for your review. When off, this vault checks only when you press a button."]);
  await pictures(session, "auto-update-off", f);
  await bring("2.1.0"); await offered(CARDS, "2.1.0", "2.0.1");
  result.outcomes.push("off by default: a newer version waits for its review");

  await session.click(control); await shows(true);
  await session.poll(`${origin(CARDS)} === "Version 2.1.0 from Homelab"`); await offered(DRAW, "1.3.0", "1.2.0");
  assertEquals([await policy("family"), await policy("work"), (await admin.find("family", CARDS)).source.version, (await admin.find("family", DRAW)).source.version, await session.evaluate(gone(offer(CARDS)))],
    [[true, "vault"], [false, "default"], "2.1.0", "1.2.0", true]);
  await pictures(session, "auto-update-on", f);
  await openVault(session, f.server, "family"); await shows(true);
  result.outcomes.push("turned on: the vault changes by itself to a version that may do nothing new, one that wants more access waits; the other vault did not change");

  await session.click(control); await shows(false); assertEquals(await policy("family"), [false, "vault"]);
  await bring("2.2.0"); await offered(CARDS, "2.2.0", "2.1.0");
  result.outcomes.push("turned off: the next version waits again");

  const pinned = await boot(scope, { GLOBNOTES__PLUGINS_ALLOWEDSOURCES: "official", GLOBNOTES__PLUGINS_SOURCES_OFFICIAL_URL: git.url("official.git"), GLOBNOTES_FAMILY_PLUGINS_AUTOUPDATE: "true" });
  const fresh = await browser({ ...f, server: pinned }, alex), line = '[data-plugin-policy="auto-update"]';
  assertEquals(await fresh.evaluate(`[${gone(control)}, ${text(`${line} .setting-row-control`)}, ${text(`${line} [role=note]`)}]`), [true, "On", "Set by the server configuration"]);
  await pictures(fresh, "auto-update-server", f);
  result.outcomes.push("set by the server configuration: its value and who set it, no switch");
  return session;
}

// --- The daily check ---------------------------------------------------------------

/** What the server recorded is put in its place: a real check comes 15 minutes
 * after the start at the earliest. */
async function lastCheck(f) {
  const { server, git, result } = f, session = await browser(f, alex), before = git.requests.length;
  await session.send("Emulation.setTimezoneOverride", { timezoneId: "America/Los_Angeles" });
  const lines = () => session.evaluate('[...document.querySelectorAll("[data-plugin-source-check]")].map(line => line.textContent.replaceAll("\\u202f", " "))');
  const record = (...sources) => Deno.writeTextFile(`${server.versions}/plugin-source-checks.json`, JSON.stringify({ version: 1, sources: sources.map(([id, at, failure]) => ({ id, at: Date.parse(at), failure })) }));
  const control = '[data-plugin-policy="auto-update"] [role="switch"]', [early, late] = ["2026-12-30T18:05:00Z", "2026-12-31T02:30:00Z"];
  const shows = async (name, expected) => { await openVault(session, server, "family"); assertEquals(await lines(), expected); await pictures(session, name, f); };

  await record(["official", early, null]); await openVault(session, server, "family");
  assertEquals(await lines(), []);
  await session.click(control); await session.poll('document.querySelectorAll("[data-plugin-source-check]").length === 1');
  await Deno.remove(`${server.versions}/plugin-source-checks.json`);
  await shows("last-check-none", []);
  result.outcomes.push("nothing while the setting is off, or before the first check");
  await record(["official", early, null], ["homelab", late, null]);
  await shows("last-check-done", ["Official: the last automatic check started on 12/30/2026, 10:05:00 AM.", "Homelab: the last automatic check started on 12/30/2026, 6:30:00 PM."]);
  await record(["official", early, null], ["homelab", late, "unreachable"]);
  await shows("last-check-failed", ["Official: the last automatic check started on 12/30/2026, 10:05:00 AM.",
    "Homelab: the check on 12/30/2026, 6:30:00 PM failed. Homelab can't be reached right now. The next one is a day later."]);
  await record(...["official", "homelab"].map(id => [id, late, "postponed"]));
  await shows("last-check-postponed", ["Official", "Homelab"].map(name => `${name}: not checked on 12/30/2026, 6:30:00 PM, because the saved time of the last check could not be used. The next check is a day later.`));
  assertEquals(git.requests.slice(before), []);
  result.outcomes.push("checked, failed and postponed, in the time zone of the browser; showing it contacts no source");
  return session;
}

// --- Layout and pictures ---------------------------------------------------------

const settle = "document.fonts.ready.then(() => Promise.all(document.getAnimations().map(one => one.finished.catch(() => {})))).then(() => new Promise(next => requestAnimationFrame(() => requestAnimationFrame(next))))";
/** What does not fit, in the topmost dialog. */
const fits = `(() => {
  const dialog = [...document.querySelectorAll("[role=dialog]")].at(-1), pane = dialog.querySelector("[data-settings-content]") ?? dialog, box = one => one.getBoundingClientRect(), edge = box(pane);
  const cut = [...pane.querySelectorAll("*")].filter(one => box(one).width && !one.closest(".sr-only") && one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).overflowX !== "visible").map(one => one.textContent.trim());
  const outside = [...pane.querySelectorAll("button,input,p,span,h2,h3,label")].filter(one => box(one).width && !one.closest(".sr-only") && (box(one).right > edge.right + 1 || box(one).left < edge.left - 1)).map(one => one.textContent.trim());
  return { hidden: Math.max(0, pane.scrollHeight - pane.clientHeight), sideways: pane.scrollWidth - pane.clientWidth, cut, outside };
})()`;
const VIEWS = [["desktop", 1280, 900], ["phone", 360, 800]].flatMap(([device, width, height]) => ["light", "dark"].map(theme => ({ device, width, height, theme })));
async function pictures(session, name, { artifacts, result }) {
  for (const { device, width, height, theme } of VIEWS) {
    const size = tall => session.send("Emulation.setDeviceMetricsOverride", { width, height: tall, deviceScaleFactor: 1, mobile: false });
    let tall = height;
    await size(tall);
    await session.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    await session.poll(`document.documentElement.style.colorScheme === "${theme}"`); await session.evaluate(settle);
    let seen = await session.evaluate(fits);
    // Tall enough to show the whole page or dialog without scrolling.
    for (let turn = 0; turn < 4 && seen.hidden > 0; turn++) { tall += Math.ceil(seen.hidden / 0.8) + 2; await size(tall); await session.evaluate(settle); seen = await session.evaluate(fits); }
    assertEquals([name, device, theme, seen], [name, device, theme, { hidden: 0, sideways: 0, cut: [], outside: [] }]);
    await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
    await session.evaluate(`(() => { const nav = document.querySelector(".settings-nav"), group = nav?.querySelector('[data-settings-nav-id="core:plugins"]')?.closest(".settings-nav-group"); if (group && innerWidth < 640) nav.scrollTop += group.getBoundingClientRect().top - nav.getBoundingClientRect().top - 4; })()`);
    await session.evaluate(settle);
    const { data } = await session.send("Page.captureScreenshot", { format: "png" });
    await Deno.writeFile(`${artifacts}/${name}-${device}-${theme}.png`, Uint8Array.from(atob(data), char => char.charCodeAt(0)), { createNew: true });
  }
  result.pictures.push(name);
  await session.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
}

async function layout(f) {
  const { scope, admin, result } = f, session = await browser(f, alex);
  await pictures(session, "installed", f);
  await openReview(session, turnOnButton, "Turn on plugin"); await pictures(session, "turn-on", f); await session.button("Cancel", top); await dialogGone(session);
  await openReview(session, offer(DRAW), "Review update"); await pictures(session, "review-update", f);
  await admin.setEnabled("family", MARK, false); await session.click(confirm); await session.poll(`!!document.querySelector('${note}')`);
  await pictures(session, "changed-meanwhile", f); await session.button("Keep 1.2.0", top); await dialogGone(session);
  await openReview(session, turnOnButton, "Turn on plugin");
  const wire = await interrupt(session, ["plugin-sources/accept", "plugin-host"], { before: true });
  await session.click(confirm); await session.poll(`${text(`${stepNotice(JOURNAL)} button`)} === "Check current status"`);
  await pictures(session, "connection-lost", f); await wire.close();
  await session.click(`${stepNotice(JOURNAL)} button`); await said(session, JOURNAL, `The plugin is not on. ${later}`);

  await admin.accept("family", LONG, (await admin.store("family", "homelab", LONG)).fingerprint);
  await session.poll(`!!document.querySelector(${JSON.stringify(toggle(LONG))})`);
  for (const [width, height] of [[1280, 900], [360, 800]]) {
    await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }); await session.evaluate(settle);
    const { hidden: _, ...seen } = await session.evaluate(fits);
    assertEquals([width, seen, await session.evaluate(`[...document.querySelectorAll('${row(LONG)} :is(.plugin-row-name, .plugin-row-browser, .plugin-row-origin, .plugin-row-action-lane button)')].map(one => one.textContent.trim())`)],
      [width, { sideways: 0, cut: [], outside: [] }, ["Household recipe collection", "Runs in browser", "Version 1.0.0 from Homelab", "Open settings"]]);
  }

  const bare = await boot(scope, { GLOBNOTES__PLUGINS_ALLOWEDSOURCES: "official" }), fresh = await browser({ ...f, server: bare }, alex);
  assertEquals(await fresh.evaluate(`[${text("[data-plugin-sources] .setting-row-help")}, document.querySelectorAll("[data-plugin-group] h3").length, document.querySelectorAll('.plugin-row-offer, [data-plugin-sources] button, [data-plugin-policy="auto-update"]').length]`),
    ["No source is set up on this server yet, so there are no other plugins to browse. Sources are added in the server configuration.", 0, 0]);
  await pictures(fresh, "no-source", f);
  result.outcomes.push("every state at 1280 and 360 px, light and dark: nothing cut, outside or scrolling sideways");
  return session;
}

// --- The case ---------------------------------------------------------------------

const VARIANTS = { "turn-on": turnOn, "two-admins": twoAdmins, "lost-reply": lostReply, "auto-update": autoUpdate, "last-check": lastCheck, layout };
async function run() {
  const { variant } = parseFixtureArguments("plugin-sources-native", Deno.args);
  const parent = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS") ?? await Deno.makeTempDir({ prefix: "plugin-sources-native-" });
  await Deno.mkdir(parent, { recursive: true });
  for (const name of variant ? [variant] : Object.keys(VARIANTS)) {
    const artifacts = `${parent}/${name}`, result = { variant: name, outcomes: [], pictures: [] };
    await Deno.mkdir(artifacts);
    let primary;
    try {
      await fixtureScope(async scope => {
        const sessions = [], fixture = { scope, sessions, artifacts, result, ...await prepare(scope) };
        await runWithNativeDiagnostics(async () => {
          const session = await VARIANTS[name](fixture);
          Object.assign(result, await session.evaluate("({ origin: location.origin, secure: isSecureContext })"));
          assert(new URL(result.origin).hostname === "globnotes.test"); assertEquals(result.secure, false);
          assertEquals(sessions.flatMap(({ errors }) => errors), []);
        }, Object.fromEntries(["first", "second"].map((label, at) => [label, () => sessions[at] && captureNativeDiagnostics(sessions[at], { imagePaths: [`${artifacts}/failure-${label}.png`] })])),
        (_error, failures) => { result.diagnosticFailures = failures; });
      });
    } catch (error) {
      primary = error; result.failure = String(error);
      throw error;
    } finally {
      await finalizeNativeCase({ error: primary, report: () => Deno.writeTextFile(`${artifacts}/result.json`, JSON.stringify(result, null, 2), { createNew: true }) });
    }
  }
}

if (import.meta.main) await run();
