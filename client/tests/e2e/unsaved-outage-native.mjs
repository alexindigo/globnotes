// SPDX-License-Identifier: LGPL-3.0-only
// What is open stays open while the server gives no answer: over ordinary HTTP,
// with a real server that is stopped, or one that is fine while a reply is lost.
import { assert, assertEquals } from "@std/assert";
import { createUuid } from "../../../shared/uuid.ts";
import { bootServer } from "../../../tests/helpers/boot.ts";
import { repositoryBuild } from "../../../tests/helpers/completed_build.ts";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { fixtureScope } from "./fixture-ownership.mjs";
import { captureNativeDiagnostics } from "./harness-helpers.mjs";
import { applicationServer, bindAddress, httpOrigin } from "./http-origin.mjs";
import { finalizeNativeCase, runWithNativeDiagnostics } from "./native-case-finalization.mjs";
import { nativeSession } from "./native-cdp-session.mjs";
import { parseFixtureArguments } from "./native-fixture-cases.mjs";
import { fillNativeInput, openNativeSettings, signInNative } from "./settings-access-native.mjs";
import { showSidebar } from "./sidebar-navigation-native.mjs";

const prefix = "/notes", account = { login: "alex", password: "native-vault-fixture-password" };
const REFUSED = "That page can't be opened right now. Please try again.";
const editor = ".content-column .cm-content[contenteditable=true]";
const top = '[data-modal-top="true"]';
const loseChecks = url => /\/_\/api\/(vaults|config|auth-check)(\?|$)/.test(url) && "drop";
const until = (predicate, label) => waitUntil(async () => await predicate() ? done() : pending({ label }), { label, intervalMs: 25 });

// --- The server, and a browser that reaches it through one fixed address ------

async function world(scope, build) {
  const { value: root } = await scope.acquire(() => Deno.makeTempDir({ prefix: "unsaved-outage-" }), path => Deno.remove(path, { recursive: true }));
  for (const name of ["alpha", "beta"]) await Deno.mkdir(`${root}/${name}`);
  await Deno.writeTextFile(`${root}/alpha/Same.md`, "# Same\n\nalphacanary\n\n## Part\n\nmore\n");
  await Deno.writeTextFile(`${root}/alpha/Second.md`, "# Second\n\nsecondcanary\n");
  await Deno.writeTextFile(`${root}/beta/Same.md`, "# Same\n\nbetacanary\n");
  const launch = async () => (await scope.acquire(() => bootServer({
    GLOBNOTES__VAULTS_BASEPATH: root, GLOBNOTES_ALPHA_PATH: `${root}/alpha`, GLOBNOTES_BETA_PATH: `${root}/beta`,
    GLOBNOTES_ALPHA_ADMIN: account.login, GLOBNOTES_BETA_ADMIN: account.login,
    GLOBNOTES__ACCOUNTS_FIRST_LOGIN: account.login, GLOBNOTES__ACCOUNTS_FIRST_PASSWORD: account.password,
    GLOBNOTES__SERVER_PATHPREFIX: prefix, GLOBNOTES_ALPHA_PLUGINS_AUTOENABLE: "false", GLOBNOTES_BETA_PLUGINS_AUTOENABLE: "false",
  }, { ...applicationServer(), preserveVaultDeclarations: true, build }), server => server.close())).value;
  let server = await launch(), target = { hostname: bindAddress(), port: server.port };
  // A plain TCP pipe, so a stopped server is a refused connection for the
  // browser and a restarted one is the same address.
  const { value: listener } = await scope.acquire(() => Deno.listen({ hostname: bindAddress(), port: 0 }), value => value.close());
  async function pipe(connection) {
    if (!target) return connection.close();
    try {
      const backend = await Deno.connect(target);
      await Promise.allSettled([connection.readable.pipeTo(backend.writable), backend.readable.pipeTo(connection.writable)]);
    } catch { try { connection.close(); } catch { /* already closed */ } }
  }
  (async () => { for await (const connection of listener) void pipe(connection); })().catch(() => {});
  return { root, baseUrl: httpOrigin(listener.addr.port),
    disk: (path, vault = "alpha") => Deno.readTextFile(`${root}/${vault}/${path}.md`),
    async stop() { target = null; await server.close(); },
    async start() { server = await launch(); target = { hostname: bindAddress(), port: server.port }; },
  };
}

async function open(scope, { baseUrl }) {
  const { value: session } = await scope.acquire(() => nativeSession({ port: Number(Deno.env.get("CDP_PORT") ?? 9335) }), page => page.close());
  const open = new Set(), held = [];
  let rule = null;
  session.page.onEvent(({ method, params }) => {
    if (method === "Network.requestWillBeSent" && params.request.url.includes("/_/api/") && !/changes|events/.test(params.request.url)) open.add(params.requestId);
    if (["Network.loadingFinished", "Network.loadingFailed"].includes(method)) open.delete(params.requestId);
    if (method !== "Fetch.requestPaused") return;
    const { requestId, request } = params, act = rule?.(request.url, request.method);
    const go = () => session.send("Fetch.continueRequest", { requestId });
    if (act === "hold") held.push(go);
    else (act === "drop" ? session.send("Fetch.failRequest", { requestId, errorReason: "ConnectionReset" }) : go()).catch(() => {});
  });
  const view = () => session.evaluate(`(() => ({
    path: location.pathname.slice(${prefix.length}) + location.hash, position: history.state?.position,
    app: !!document.querySelector("[data-app-shell]"), note: document.querySelector(".toast-viewer")?.innerText.match(/\\w+canary/)?.[0] ?? null,
    editor: document.querySelector(${JSON.stringify(editor)}) && [...document.querySelectorAll(${JSON.stringify(editor + " .cm-line")})].map(line => line.textContent).join("\\n"), toasts: window.__toasts ?? [],
  }))()`);
  const page = { session, view,
    quiet: () => until(() => open.size === 0, "no request is on the way"),
    /** From here on, `next(url, method)` decides: "drop" loses the request, "hold" keeps it back. */
    async intercept(next) { rule = next; await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/_/api/*", requestStage: "Request" }] }); },
    async clear() { rule = null; await session.send("Fetch.disable"); },
    /** The first request that is kept back; call it to let it go. */
    held: () => waitUntil(() => held.length ? done(held.shift()) : pending(held.length), { label: "a request is held" }),
    shows: text => session.poll(`document.querySelector(".toast-viewer")?.getAttribute("aria-busy") === "false" && document.querySelector(".toast-viewer").innerText.includes(${JSON.stringify(text)})`),
    async load(path, text) {
      await session.goto(baseUrl + prefix + path);
      if (text) await page.shows(text);
      // Every message as it arrives. Vue measures a toast that moves up with an empty copy of it.
      await session.evaluate(`window.__toasts = []; new MutationObserver(records => { for (const { addedNodes } of records) for (const node of addedNodes)
        for (const toast of node.matches?.("[role=alert]") ? [node] : node.querySelectorAll?.("[role=alert]") ?? []) if (toast.textContent.trim()) window.__toasts.push(toast.textContent.trim()); }).observe(document.body, { childList: true, subtree: true }); true`);
      await page.quiet();
    },
    signIn: () => signInNative(session, { baseUrl }, account, { prefix }),
    /** An address in the app, as a click on a link to it would open it. */
    push: path => session.evaluate(`document.querySelector("#app").__vue_app__.config.globalProperties.$router.push(${JSON.stringify(path)}).catch(() => {}); true`),
    back: (steps = 1) => session.evaluate(`history.go(${-steps}); true`),
    async source() {
      await session.button("Edit", ".content-column"); await session.button("Source", ".content-column");
      await session.click(editor); await session.key("End", { modifiers: 2, windowsVirtualKeyCode: 35 });
      await session.poll(`/^#source:L\\d+$/.test(location.hash)`); await page.quiet();
    },
    answer: async choice => { await session.poll(`[...document.querySelectorAll(${JSON.stringify(top)})].some(dialog => dialog.innerText.includes("Save Changes"))`); await session.button(choice, top); },
  };
  return page;
}

// --- Another page can't be opened -------------------------------------------

/** One way to leave while every check is lost: nothing moves, one message. */
async function refused(page, go, before) {
  const { toasts } = await page.view();
  await go();
  await until(async () => (await page.view()).toasts.length > toasts.length, "the refusal is said");
  await page.quiet();
  await until(async () => (await page.view()).path === before.path, "the address is back");
  assertEquals(await page.view(), { ...before, toasts: [...toasts, REFUSED] });
}

const pages = {
  async "link, quick switcher, other vault, Back, two steps Back and Forward stay, then work"({ page }) {
    await page.load("/alpha/Second", "secondcanary"); await page.push("/beta/Same"); await page.shows("betacanary");
    await page.push("/alpha/Same"); await page.shows("alphacanary"); await page.push("/alpha/Second"); await page.shows("secondcanary");
    await page.back(); await page.shows("alphacanary"); await page.quiet();
    await showSidebar(page.session); await page.session.click('[title="Pin sidebar"]');
    const toSecond = `a[href="${prefix}/alpha/Second"]`, link = () => page.session.click(toSecond);
    await page.session.poll(`!!document.querySelector('${toSecond}')`); await page.quiet();
    const before = await page.view();
    await page.intercept(loseChecks);
    const forward = () => page.back(-1);
    await refused(page, link, before);
    await refused(page, async () => {
      await page.session.click('[title="Search"]'); await page.session.poll("document.activeElement?.tagName === 'INPUT'");
      await page.session.type("Second"); await page.session.poll(`[...document.querySelectorAll(${JSON.stringify(top)})].some(panel => panel.innerText.includes("Second"))`);
      await page.session.key("Enter", { windowsVirtualKeyCode: 13 });
    }, before);
    await refused(page, () => page.push("/beta/Same"), before);
    await refused(page, () => page.back(), before);
    await refused(page, () => page.back(2), before);
    await refused(page, forward, before);
    await page.clear();
    await page.back(); await page.shows("betacanary"); await forward(); await page.shows("alphacanary");
    await forward(); await page.shows("secondcanary"); await page.back(); await page.shows("alphacanary");
    await link(); await page.shows("secondcanary");
    const after = await page.view();
    assertEquals([after.path, after.position, after.toasts.length], ["/alpha/Second", before.position + 1, 6]);
  },

  async "a Settings form with edits stays when Back can't open the page before it"({ page }) {
    await page.load("/alpha/Second", "secondcanary"); await page.push("/alpha/Same"); await page.shows("alphacanary");
    await openNativeSettings(page.session, "core:branding"); await fillNativeInput(page.session, "#brand-name", "Draft name"); await page.quiet();
    const before = await page.view();
    await page.intercept(loseChecks);
    await refused(page, () => page.back(), before);
    assertEquals(await page.session.evaluate(`document.querySelector("#brand-name")?.value`), "Draft name");
  },

  async "after Discard the editor stays open with the saved text"({ page }) {
    await page.load("/alpha/Second", "secondcanary"); const { position } = await page.view();
    await page.push("/alpha/Same"); await page.shows("alphacanary");
    await page.source(); await page.session.type("GONE"); await page.quiet();
    const before = await page.view(), toSecond = () => page.back(before.position - position);
    assert(before.editor.includes("GONE"));
    await page.intercept(loseChecks);
    const saved = { ...before, editor: before.editor.replace("GONE", "") };
    await refused(page, async () => { await toSecond(); await page.answer("Discard"); }, saved);
    await page.clear();
    // Nothing is left to ask about.
    await toSecond(); await page.shows("secondcanary");
    assertEquals([(await page.view()).path, await page.session.evaluate("!!window.onbeforeunload")], ["/alpha/Second", false]);
  },

  async "access withdrawn between the click and its check shows nothing of the new page"({ page, baseUrl }) {
    const call = async (path, method, body, token) => {
      const reply = await fetch(`${baseUrl}${prefix}/_/api/${path}`, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
      assertEquals(reply.status, 200); return reply.json();
    };
    const { access_token: token } = await call("token", "POST", { username: account.login, password: account.password });
    const everybody = async level => {
      const { revision, signature, grants } = await call("access?vault=alpha", "GET", undefined, token);
      await call("access?vault=alpha", "PUT", { everybody: level, revision, signature, grants, updateId: createUuid() }, token);
    };
    await everybody("view");
    await page.load("/alpha/Same", "alphacanary");
    await page.intercept(url => url.includes("/_/api/config?") && "hold");
    await page.session.evaluate(`window.__seen = ""; new MutationObserver(() => { window.__seen += document.body.innerText; }).observe(document.body, { childList: true, subtree: true, characterData: true }); true`);
    await page.push("/alpha/Second"); const release = await page.held();
    await page.intercept(() => null); await everybody("none"); await release();
    await until(async () => (await page.view()).toasts.length > 0, "the refusal is said"); await page.quiet();
    assertEquals([(await page.view()).path, await page.session.evaluate(`(window.__seen + document.body.innerHTML).includes("secondcanary")`)], ["/alpha/Same", false]);
  },

  async "logging out with the server down leaves nothing of the vault"({ page, stop }) {
    await page.load("/alpha/Same", "alphacanary"); await openNativeSettings(page.session, "core:account"); await page.quiet();
    await stop();
    await page.session.click("button", { text: "Log out" });
    await page.session.poll(`!document.querySelector("[data-app-shell]") && document.body.innerText.trim() === "Loading Failed"`);
    assertEquals(await page.session.evaluate(`[Object.keys(sessionStorage).filter(key => /token/i.test(key)).length,
      document.title, ["canary", "Same", "Second", "alpha", "beta"].filter(word => document.body.outerHTML.includes(word))]`), [0, "globnotes", []]);
  },

  async "a first load without an answer keeps its full-page message"({ page, baseUrl }) {
    await page.intercept(url => url.includes("/_/api/config?") && "drop");
    await page.session.goto(`${baseUrl}${prefix}/alpha/Same`);
    await page.session.poll(`!document.querySelector("[data-app-shell]") && document.body.innerText.trim() === "Loading Failed"`);
  },
};
const GUEST = new Set(["access withdrawn between the click and its check shows nothing of the new page"]);

// --- The case ---------------------------------------------------------------

const VARIANTS = { pages };
async function run() {
  const { variant } = parseFixtureArguments("unsaved-outage-native", Deno.args);
  const parent = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS") ?? await Deno.makeTempDir({ prefix: "unsaved-outage-native-" });
  await Deno.mkdir(parent, { recursive: true });
  const result = { outcomes: [], failures: [], diagnosticFailures: [] }, errors = [];
  await fixtureScope(async scope => {
    const { value: build } = await scope.admit(() => repositoryBuild(scope, { required: true }));
    for (const name of variant ? [variant] : Object.keys(VARIANTS)) for (const [label, scenario] of Object.entries(VARIANTS[name])) {
      // Each scenario has its own server and browser, so one failure hides no other.
      await fixtureScope(async child => {
        const backend = await world(child, build), page = await open(child, backend);
        await runWithNativeDiagnostics(async () => {
          if (!GUEST.has(label)) await page.signIn();
          await scenario({ page, ...backend });
          assertEquals(page.session.errors, []);
          result.outcomes.push(label);
        }, { screenshot: () => captureNativeDiagnostics(page.session, { imagePaths: [`${parent}/failure-${errors.length + 1}.png`] }) },
        (_error, failures) => result.diagnosticFailures.push(...failures));
      }).catch(error => { result.failures.push(`${label}: ${error}`); errors.push(error); });
    }
  });
  await finalizeNativeCase({ error: errors[0], report: () => Deno.writeTextFile(`${parent}/result.json`, JSON.stringify(result, null, 2), { createNew: true }) });
  console.log(JSON.stringify(result, null, 2));
  if (errors.length) throw new AggregateError(errors, `${errors.length} scenarios failed`);
}

if (import.meta.main) await run();
