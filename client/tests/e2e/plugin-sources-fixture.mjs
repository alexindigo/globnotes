// SPDX-License-Identifier: LGPL-3.0-only
// What the plugin source cases share: two real git sources that count their
// requests, a server with two vaults, and the Plugins page in the browser.
import { assertEquals } from "@std/assert";
import { createUuid } from "../../../shared/uuid.ts";
import { completePassword, request } from "../../../tests/helpers/account_server_fixture.ts";
import { bootServer, fixtureSignIn } from "../../../tests/helpers/boot.ts";
import { repositoryBuild } from "../../../tests/helpers/completed_build.ts";
import { gitHttpServer } from "../../../tests/helpers/git_http_server.ts";
import { commitFiles, emptyRepository, repositoriesRoot } from "../../../tests/helpers/git_repositories.ts";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { applicationServer } from "./http-origin.mjs";
import { nativeSession } from "./native-cdp-session.mjs";
import { openNativeSettings, signInNative } from "./settings-access-native.mjs";
import { createSettingsRestartFixture } from "./settings-restart-fixture.mjs";

export const alex = { login: "alex", password: "native-vault-fixture-password" };
export const sam = { login: "sam", password: "native-second-fixture-password" };
export const JOURNAL = "daily-journal", DRAW = "excalidraw", CARDS = "recipe-cards", LONG = "household-recipes", MARK = "globnotes-mark", BOOK = "book-highlights", KANBAN = "kanban", PLACED = "house-rules", READWISE = "readwise.io";
export const [METEO, GEO] = ["api.open-meteo.com", "geocoding.open-meteo.com"];
export const [DRAWING, LIBRARIES, FONTS] = ["excalidraw.com", "libraries.excalidraw.com", "fonts.example.org"];
export const top = '[data-modal-top="true"]';
export const row = id => `[data-plugin-inventory-id="${id}"]`;
export const offer = id => `${row(id)} .plugin-row-offer button`;
export const turnOnButton = `${row(JOURNAL)} .plugin-row-toggle-lane button`;
export const toggle = id => `${row(id)} [role="switch"]`;
export const tick = host => `[data-plugin-review-tick="host:${host}"]`;
export const confirm = "[data-plugin-review-confirm]";
export const note = "[data-plugin-review-note]";
export const stepNotice = id => `${row(id)} [data-plugin-step-notice]`;
export const again = "This is how it is now. Please check it again.";
export const later = "If the server was still saving, this changes by itself.";
export const text = selector => `document.querySelector(${JSON.stringify(selector)})?.textContent.trim()`;
export const gone = selector => `!document.querySelector(${JSON.stringify(selector)})`;

// --- The source and the server ---------------------------------------------

export const service = "export function activate() {}\n";
export const plugin = (id, manifest, files = {}) => ({ id, version: manifest.version, files: Object.fromEntries(
  Object.entries({ "manifest.json": JSON.stringify({ id, license: "MIT", runtime: { server: "service.js" }, ...manifest }), "service.js": service, ...files }).map(([name, content]) => [`${id}/${name}`, content])) });
export const journal = plugin(JOURNAL, { name: "Daily journal", version: "1.1.0", hooks: ["on-save"],
  capabilities: { network: [METEO, GEO], imports: false, read: ["Journal"], write: ["Journal"] } }, { "styles.css": ".daily-journal { color: inherit; }\n" });
export const drawings = (version, network, more = {}, files = {}) => plugin(DRAW, { name: "Excalidraw drawings", version, ...more,
  capabilities: { network, imports: false, read: ["vault"], write: ["Drawings", ...more.hooks ? ["Images"] : []] } }, { "client.js": "export default () => [];\n", ...files });
export const DRAW_OLD = drawings("1.2.0", [LIBRARIES, FONTS]);
export const DRAW_NEW = drawings("1.3.0", [LIBRARIES, DRAWING], { hooks: ["pre-rename", "pre-delete"] }, { "styles.css": ".excalidraw { color: inherit; }\n" });
export const cardsAt = version => plugin(CARDS, { name: "Recipe cards", version, capabilities: { network: false, imports: false, read: ["vault"], write: [] },
  settings: [{ id: "cards", label: "Cards", renderer: { kind: "declarative-v1", version: 1 }, fields: [{ key: "photos", label: "Show photos", type: "toggle", default: true }] }] });
export const cards = cardsAt("2.0.1");
// The longest name, with both labels that share its line.
export const long = plugin(LONG, { name: "Household recipe collection", version: "1.0.0", runtime: { server: "service.js", client: "app.js" }, capabilities: { network: false, imports: false, read: ["vault"], write: [] },
  settings: [{ id: "main", label: "Main", renderer: { kind: "declarative-v1", version: 1 }, fields: [{ key: "photos", label: "Show photos", type: "toggle", default: true }] }] }, { "app.js": service });
// Writes a note as soon as it runs.
export const book = (version = "2.0.1") => plugin(BOOK, { name: "Book highlights", version, hooks: ["on-save"], capabilities: { network: [READWISE], imports: false, read: ["Highlights"], write: ["Highlights"] } },
  { "service.js": `export async function activate(ctx) { await ctx.files.requestWrite("Highlights/Dune.md", new TextEncoder().encode("Fear is the mind-killer.\\n"), { base: { kind: "absent" }, onStale: "refuse" }); }\n`, "client.js": "export default () => [];\n", "styles.css": ".book { color: inherit; }\n" });
export const kanban = { ...plugin(KANBAN, { name: "Kanban boards", version: "1.4.0" }), minAppVersion: "99.0.0" };
export const builtIn = plugin(MARK, { name: "Text highlighting", version: "9.0.0" }), placed = plugin(PLACED, { name: "House rules", version: "1.0.0" });
export const described = { [BOOK]: ["Book highlights", "Brings your Readwise highlights into this vault, one note per book.", "Tomas Vance"], [KANBAN]: ["Kanban boards", "Shows a note's task lists as columns you can drag between."],
  [MARK]: ["Text highlighting", "Marks words in your notes."], [PLACED]: ["House rules", "Reminds you of the rules of this house."], [LONG]: ["Household recipe collection", "Shows all recipes."], [JOURNAL]: ["Daily journal", "Starts a new note for each day, with the weather."], [DRAW]: ["Excalidraw drawings", "Opens and edits drawings stored beside your notes."], [CARDS]: ["Recipe cards", "Shows recipes as cards."] };
export const repository = plugins => ({ "registry.json": JSON.stringify({ version: 1, plugins: plugins.map(({ id, version, minAppVersion }) => ({ id, version, minAppVersion, name: described[id][0], author: described[id][2] ?? "globnotes", description: described[id][1] })) }),
  ...Object.assign({}, ...plugins.map(({ files }) => files)) });

export async function boot(scope, sources, { folders = {}, restarts } = {}) {
  const { value: root } = await scope.acquire(() => Deno.makeTempDir({ prefix: "plugin-sources-native-" }), path => Deno.remove(path, { recursive: true }));
  const env = { GLOBNOTES__VAULTS_BASEPATH: root, GLOBNOTES__METADATA_PATH: `${root}/state`, GLOBNOTES__ACCOUNTS_FIRST_LOGIN: alex.login, GLOBNOTES__ACCOUNTS_FIRST_PASSWORD: alex.password, ...sources };
  for (const name of ["family", "work"]) {
    await Deno.mkdir(`${root}/${name}`);
    await Deno.writeTextFile(`${root}/${name}/Garden plan.md`, "Tomatoes along the south wall, beans behind them.\n");
    env[`GLOBNOTES_${name.toUpperCase()}_PATH`] = `${root}/${name}`;
    env[`GLOBNOTES_${name.toUpperCase()}_ADMIN`] = alex.login;
  }
  for (const [path, content] of Object.entries(folders)) {
    const file = `${root}/state/_/plugins/${path}`;
    await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true }); await Deno.writeTextFile(file, content);
  }
  const build = (await scope.admit(() => repositoryBuild(scope, { required: true }))).value;
  // Between two launches the files of a stopped server can be changed.
  let broken = async () => {};
  const launch = async () => { await broken(); return await bootServer(env, { ...applicationServer(), preserveVaultDeclarations: true, build }); };
  const { value: first } = await scope.acquire(launch, server => server.close());
  const files = { root, versions: `${root}/state/_`, breakBeforeStart: change => { broken = change; } };
  if (!restarts) return Object.assign(first, files);
  const { value: server } = await scope.acquire(() => createSettingsRestartFixture({ initialServer: first, launch, directory: restarts, holdRequests: true }), backend => backend.close());
  return Object.assign(server, files);
}

/** The server's API as one account. */
export function api(server, token) {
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
export async function prepare(scope, options) {
  const root = await repositoriesRoot(scope), directories = {};
  for (const name of ["official", "homelab"]) directories[name] = await emptyRepository(root, `${name}.git`);
  await commitFiles(directories.official, repository([journal, DRAW_OLD]));
  await commitFiles(directories.homelab, repository([cards, long]));
  const git = await gitHttpServer(scope, root);
  const server = await boot(scope, { GLOBNOTES__PLUGINS_ALLOWEDSOURCES: "official,homelab",
    ...Object.fromEntries(Object.keys(directories).map(name => [`GLOBNOTES__PLUGINS_SOURCES_${name.toUpperCase()}_URL`, git.url(`${name}.git`)])) }, options);
  const admin = api(server, await fixtureSignIn(server.baseUrl, alex));
  await admin.store("family", "official", JOURNAL);
  const old = await admin.store("family", "official", DRAW);
  await admin.accept("family", DRAW, old.fingerprint, LIBRARIES, FONTS);
  await admin.accept("family", CARDS, (await admin.store("family", "homelab", CARDS)).fingerprint);
  await commitFiles(directories.official, repository([journal, DRAW_NEW]));
  await admin.store("work", "official", DRAW);
  return { server, git, admin, push: (plugins, name = "official") => commitFiles(directories[name], repository(plugins)),
    /** A source that gives no usable answer, and back. */
    setReachable: (name, on) => Deno.rename(...on ? [`${directories[name]}.off`, directories[name]] : [directories[name], `${directories[name]}.off`]) };
}

export async function secondAdmin({ server, admin }) {
  const { revision, signature } = await admin.call("access", "family"), temporaryPassword = "temporary-second-fixture-password";
  await admin.call("accounts", "family", { login: sam.login, temporaryPassword, level: "admin", operationId: createUuid(), revision, signature });
  await completePassword(server, await fixtureSignIn(server.baseUrl, { ...sam, password: temporaryPassword }), temporaryPassword, sam.password, createUuid());
}

// --- The page --------------------------------------------------------------

export async function browser({ scope, sessions, server }, person) {
  const { value: session } = await scope.acquire(() => nativeSession({ port: Number(Deno.env.get("CDP_PORT") ?? 9335) }), page => page.close());
  sessions.push(session);
  await signInNative(session, server, person);
  await openVault(session, server, "family");
  return session;
}
export async function openVault(session, server, vault) {
  await session.goto(`${server.baseUrl}/${vault}/Garden%20plan`);
  await session.poll(`${text(".toast-viewer")}?.includes("Tomatoes")`);
  await openNativeSettings(session, "core:plugins");
  await session.poll(`!!document.querySelector(${JSON.stringify(row(MARK))})`);
}
export async function openReview(session, button, title) {
  await session.click(button);
  await reviewShown(session, title);
}
export const reviewShown = (session, title) => session.poll(`${text(`${top} h2`)} === ${JSON.stringify(title)}`);
export const said = (session, id, expected) => session.poll(`${text(`${stepNotice(id)}`)} === ${JSON.stringify(expected)}`);
export const dialogGone = session => session.poll(gone(confirm));
/** Groups and lines as the dialog shows them, with the state of each tick. */
export const dialog = session => session.evaluate(`[...document.querySelectorAll('${top} .settings-section')].map(group => [group.querySelector("h3").textContent,
  ...[...group.querySelectorAll("li")].map(line => [line.firstElementChild.textContent, line.querySelector("input")?.checked ?? null])])`);
export const pageGroups = session => session.evaluate(`[...document.querySelectorAll("[data-plugin-group]")].map(group => [group.querySelector("h3")?.textContent ?? null,
  [...group.querySelectorAll(".plugin-row-name")].map(name => name.textContent)])`);
export const focused = session => session.evaluate(`(() => { const one = document.activeElement; return [one.closest("[data-plugin-inventory-id]")?.dataset.pluginInventoryId ?? null, one.getAttribute("role") ?? one.textContent.trim(), !!one.closest('${top}')]; })()`);
export const KEYS = { Enter: ["Enter", 13, "\r"], " ": ["Space", 32, " "], Tab: ["Tab", 9], Escape: ["Escape", 27] };
/** With its text: that is what presses a button or a tick. */
export async function press(session, key, modifiers = 0) {
  const [code, windowsVirtualKeyCode, text] = KEYS[key];
  await session.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code, modifiers, windowsVirtualKeyCode, ...text ? { text } : {} });
  await session.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers, windowsVirtualKeyCode });
}
/** `back`: with Shift. `from`: where the keyboard starts. */
export async function tabTo(session, selector, { back = false, from } = {}) {
  if (from) await session.evaluate(`document.querySelector(${JSON.stringify(from)}).focus()`);
  for (let presses = 0; presses < 40; presses++) {
    if (await session.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`)) return;
    await press(session, "Tab", back ? 8 : 0);
  }
  throw Error(`Tab never reached ${selector}`);
}
/** Name and description as a screen reader gets them. */
export async function accessible(session, selector) {
  const { root } = await session.send("DOM.getDocument"), { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector });
  const { nodes: [node] } = await session.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false });
  return [node.role.value, node.name.value, node.description?.value ?? ""];
}

/** Ends requests in the browser: `before` the server got them, or after it
 * answered. */
export async function interrupt(session, path, { before = false } = {}) {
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

// --- Layout and pictures ---------------------------------------------------------

export const settle = "document.fonts.ready.then(() => Promise.all(document.getAnimations().map(one => one.finished.catch(() => {})))).then(() => new Promise(next => requestAnimationFrame(() => requestAnimationFrame(next))))";
/** What does not fit, in the topmost dialog. */
export const fits = `(() => {
  const dialog = [...document.querySelectorAll("[role=dialog]")].at(-1), pane = dialog.querySelector("[data-settings-content]") ?? dialog, box = one => one.getBoundingClientRect(), edge = box(pane);
  const cut = [...pane.querySelectorAll("*")].filter(one => box(one).width && !one.closest(".sr-only") && one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).overflowX !== "visible").map(one => one.textContent.trim());
  const outside = [...pane.querySelectorAll("button,input,p,span,h2,h3,label")].filter(one => box(one).width && !one.closest(".sr-only") && (box(one).right > edge.right + 1 || box(one).left < edge.left - 1)).map(one => one.textContent.trim());
  return { hidden: Math.max(0, pane.scrollHeight - pane.clientHeight), sideways: pane.scrollWidth - pane.clientWidth, cut, outside };
})()`;
export const VIEWS = [["desktop", 1280, 900], ["phone", 360, 800]].flatMap(([device, width, height]) => ["light", "dark"].map(theme => ({ device, width, height, theme })));
export async function pictures(session, name, { artifacts, result }) {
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

