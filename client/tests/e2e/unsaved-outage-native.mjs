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
const isCheck = url => /\/_\/api\/(vaults|config|auth-check)(\?|$)/.test(url);
const loseChecks = url => isCheck(url) && "drop";
const until = (predicate, label) => waitUntil(async () => await predicate() ? done() : pending({ label }), { label, intervalMs: 25 });

// --- The server, and a browser that reaches it through one fixed address ------

/** Two vaults with notes, any number of `empty` ones, and more `notes` by path. */
export async function world(scope, build, { empty = [], notes = {} } = {}) {
  const { value: root } = await scope.acquire(() => Deno.makeTempDir({ prefix: "unsaved-outage-" }), path => Deno.remove(path, { recursive: true }));
  for (const name of ["alpha", "beta", ...empty]) await Deno.mkdir(`${root}/${name}`);
  await Deno.writeTextFile(`${root}/alpha/Same.md`, "# Same\n\nalphacanary\n\n## Part\n\nmore\n");
  await Deno.writeTextFile(`${root}/alpha/Second.md`, "# Second\n\nsecondcanary\n");
  await Deno.writeTextFile(`${root}/beta/Same.md`, "# Same\n\nbetacanary\n");
  for (const [path, text] of Object.entries(notes)) {
    await Deno.mkdir(`${root}/${path.slice(0, path.lastIndexOf("/"))}`, { recursive: true });
    await Deno.writeTextFile(`${root}/${path}.md`, text);
  }
  const launch = async () => (await scope.acquire(() => bootServer({
    GLOBNOTES__VAULTS_BASEPATH: root, GLOBNOTES_ALPHA_PATH: `${root}/alpha`, GLOBNOTES_BETA_PATH: `${root}/beta`,
    GLOBNOTES_ALPHA_ADMIN: account.login, GLOBNOTES_BETA_ADMIN: account.login,
    GLOBNOTES__ACCOUNTS_FIRST_LOGIN: account.login, GLOBNOTES__ACCOUNTS_FIRST_PASSWORD: account.password,
    GLOBNOTES__SERVER_PATHPREFIX: prefix, GLOBNOTES_ALPHA_PLUGINS_AUTOENABLE: "false", GLOBNOTES_BETA_PLUGINS_AUTOENABLE: "false",
    ...Object.fromEntries(empty.flatMap(name => [["PATH", `${root}/${name}`], ["ADMIN", account.login], ["PLUGINS_AUTOENABLE", "false"]].map(([key, value]) => [`GLOBNOTES_${name.toUpperCase()}_${key}`, value]))),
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

export async function open(scope, { baseUrl }) {
  const { value: session } = await scope.acquire(() => nativeSession({ port: Number(Deno.env.get("CDP_PORT") ?? 9335) }), page => page.close());
  const open = new Map(), held = [], checks = [];
  let rule = null;
  session.page.onEvent(({ method, params }) => {
    if (method === "Network.requestWillBeSent" && params.request.url.includes("/_/api/") && !/changes|events/.test(params.request.url)) {
      open.set(params.requestId, params.request.url); if (isCheck(params.request.url)) checks.push(params.request.url);
    }
    if (["Network.loadingFinished", "Network.loadingFailed"].includes(method)) open.delete(params.requestId);
    if (method !== "Fetch.requestPaused") return;
    const { requestId, request } = params, act = rule?.(request.url, request.method);
    const go = () => session.send("Fetch.continueRequest", { requestId });
    if (act === "hold") held.push(Object.assign(go, { url: request.url }));
    else (act === "drop" ? session.send("Fetch.failRequest", { requestId, errorReason: "ConnectionReset" })
      : act === "503" ? session.send("Fetch.fulfillRequest", { requestId, responseCode: 503 }) : go()).catch(() => {});
  });
  const view = () => session.evaluate(`(() => ({
    path: location.pathname.slice(${prefix.length}) + location.hash, position: history.state?.position,
    app: !!document.querySelector("[data-app-shell]"), note: document.querySelector(".toast-viewer")?.innerText.match(/\\w+canary/)?.[0] ?? null,
    editor: document.querySelector(${JSON.stringify(editor)}) && [...document.querySelectorAll(${JSON.stringify(editor + " .cm-line")})].map(line => line.textContent).join("\\n"), toasts: window.__toasts ?? [],
  }))()`);
  const page = { session, view, checks,
    quiet: () => waitUntil(() => open.size === 0 ? done() : pending([...open.values()]), { label: "no request is on the way", intervalMs: 25 }),
    /** From here on, `next(url, method)` decides: "drop" loses the request, "hold" keeps it back, "503" answers as a proxy does. */
    async intercept(next) { rule = next; await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/_/api/*", requestStage: "Request" }] }); },
    async clear() { rule = null; await session.send("Fetch.disable"); },
    /** The first request that is kept back; call it to let it go. */
    held: () => waitUntil(() => held.length ? done(held.shift()) : pending(held.length), { label: "a request is held" }),
    /** Waits for a request that is kept back, and leaves it there. */
    asked: (match = () => true) => waitUntil(() => held.some(go => match(go.url)) ? done() : pending(held.map(go => go.url)), { label: "a request is kept back" }),
    /** Lets everything go that is kept back, and keeps nothing more. */
    async release() { rule = () => null; for (const go of held.splice(0)) await go(); },
    shows: text => session.poll(`document.querySelector(".toast-viewer")?.getAttribute("aria-busy") === "false" && document.querySelector(".toast-viewer").innerText.includes(${JSON.stringify(text)})`),
    async visit(path, text) {
      open.clear(); // the requests of the document before this one
      await session.goto(baseUrl + prefix + path);
      if (text) await page.shows(text);
    },
    async recordToasts() {
      // Every message as it arrives. Vue measures a toast that moves up with an empty copy of it.
      await session.evaluate(`window.__toasts = []; new MutationObserver(records => { for (const { addedNodes } of records) for (const node of addedNodes)
        for (const toast of node.matches?.("[role=alert]") ? [node] : node.querySelectorAll?.("[role=alert]") ?? []) if (toast.textContent.trim()) window.__toasts.push(toast.textContent.trim()); }).observe(document.body, { childList: true, subtree: true }); true`);
    },
    async load(path, text) {
      await page.visit(path, text); await page.recordToasts();
      await page.quiet();
    },
    signIn: () => signInNative(session, { baseUrl }, account, { prefix }),
    /** An address in the app, as a click on a link to it would open it. */
    push: path => session.evaluate(`document.querySelector("#app").__vue_app__.config.globalProperties.$router.push(${JSON.stringify(path)}).catch(() => {}); true`),
    back: (steps = 1) => session.evaluate(`history.go(${-steps}); true`),
    async toEnd() { await session.click(editor); await session.key("End", { modifiers: 2, windowsVirtualKeyCode: 35 }); },
    async source() {
      await session.button("Edit", ".content-column"); await session.button("Source", ".content-column"); await page.toEnd();
      await session.poll(`/^#source:L\\d+$/.test(location.hash)`); await page.quiet();
    },
    /** Enter and a line of text, until the address names that line. */
    async line(text) {
      await page.toEnd();
      await session.key("Enter", { windowsVirtualKeyCode: 13 }); await session.type(text);
      await session.poll(`location.hash === "#source:L" + document.querySelectorAll(${JSON.stringify(editor + " .cm-line")}).length`);
    },
    status: () => session.evaluate(`document.querySelector("[data-note-save-status]")?.innerText ?? ""`),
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

/** The API as the account that manages both vaults. */
async function admin(baseUrl) {
  let token;
  const call = async (path, method = "GET", body) => {
    const reply = await fetch(`${baseUrl}${prefix}/_/api/${path}`, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
    assertEquals(reply.status, 200); return reply.json();
  };
  token = (await call("token", "POST", { username: account.login, password: account.password })).access_token;
  return {
    async everybody(level) {
      const { revision, signature, grants } = await call("access?vault=alpha");
      await call("access?vault=alpha", "PUT", { everybody: level, revision, signature, grants, updateId: createUuid() });
    },
    brandName: async () => (await call("config?vault=alpha")).brand.name ?? null,
    /** A change that makes every open page of the vault check what it may do. */
    async change() {
      const { policy: { revision, signature }, plugins } = await call("plugin-host?vault=alpha"), { id, enabled } = plugins.find(plugin => plugin.id === "globnotes-callout");
      await call(`plugin-host/${id}/enabled?vault=alpha`, "PUT", { enabled: !enabled, revision, signature });
    },
  };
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
    // The question is asked: the server answers, and is gone by the time of the answer.
    let checks = 0; await page.intercept(url => isCheck(url) && checks++ > 0 && "drop");
    const saved = { ...before, editor: before.editor.replace("GONE", "") };
    await refused(page, async () => { await toSecond(); await page.answer("Discard"); }, saved);
    await page.clear();
    // Nothing is left to ask about.
    await toSecond(); await page.shows("secondcanary");
    assertEquals([(await page.view()).path, await page.session.evaluate("!!window.onbeforeunload")], ["/alpha/Second", false]);
  },

  async "access withdrawn between the click and its check shows nothing of the new page"({ page, baseUrl }) {
    const { everybody } = await admin(baseUrl);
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
// --- Writing goes on while the server gives no answer -------------------------

const SAME = "# Same\n\nalphacanary\n\n## Part\n\nmore\n";
const typing = {
  async "server stopped: Enter and typing on keep editor and text, and Save stores all of it later"({ page, stop, start, disk }) {
    await page.load("/alpha/Same", "alphacanary"); await page.source();
    const before = await page.view(); page.checks.length = 0;
    await stop();
    await page.line("FIRST"); await page.line("SECOND"); await page.line("THIRD");
    const after = await page.view();
    assertEquals([after, page.checks], [{ ...before, path: "/alpha/Same#source:L11", editor: `${SAME}\nFIRST\nSECOND\nTHIRD` }, []]);
    await start();
    await page.session.button("Save", ".content-column");
    await until(async () => await disk("Same") === `${SAME}\nFIRST\nSECOND\nTHIRD`, "all of it is on the disk");
  },

  async "a healthy server and lost checks: typing on and Save work"({ page, disk }) {
    await page.load("/alpha/Same", "alphacanary"); await page.source(); page.checks.length = 0;
    await page.intercept(loseChecks);
    await page.line("FIRST"); await page.line("SECOND");
    await page.session.button("Save", ".content-column");
    await until(async () => await disk("Same") === `${SAME}\nFIRST\nSECOND`, "all of it is on the disk");
    await page.line("LATER"); await page.session.button("Save", ".content-column");
    await until(async () => await disk("Same") === `${SAME}\nFIRST\nSECOND\nLATER`, "newer text is on the disk");
    assertEquals([page.checks, (await page.view()).toasts], [[], []]);
  },

  async "server stopped: Edit, Source, WYSIWYG, Preview, a line link and a heading link work"({ page, stop, start }) {
    await page.load("/alpha/Same", "alphacanary"); page.checks.length = 0;
    const { session } = page, mode = name => session.button(name, ".content-column");
    await stop();
    await session.evaluate(`document.querySelector('[data-app-shell] .toast-viewer').insertAdjacentHTML("beforeend", '<a id="to-line" href="#view:L3">line</a><a id="to-part" data-heading-link href="#part">part</a>'); true`);
    await session.click("#to-line"); await session.poll(`location.hash === "#view:L3"`);
    await session.click("#to-part"); assertEquals((await page.view()).note, "alphacanary");
    await mode("Edit"); await session.poll(`!!document.querySelector(${JSON.stringify(editor)}) || !!document.querySelector(${JSON.stringify(rich)})`);
    await mode("Source"); await page.toEnd();
    await session.type("TYPED"); await mode("WYSIWYG");
    await session.poll(`location.hash === "#edit" && document.querySelector(${JSON.stringify(rich)})?.innerText.includes("TYPED")`);
    await mode("Preview"); await session.poll(`!!document.querySelector(".preview-buffer")`);
    await mode("Source"); await session.poll(`document.querySelector(${JSON.stringify(editor)})?.innerText.includes("TYPED")`);
    assertEquals(page.checks, []);
    await mode("Preview"); await start(); await mode("Source"); await mode("Preview");
    await session.poll(`document.querySelector(".preview-buffer")?.innerText.includes("TYPED")`);
  },

  async "after a failed Save, Enter and typing on keep the text"({ page, stop }) {
    await page.load("/alpha/Same", "alphacanary"); await page.source(); await page.session.type("KEPT");
    await stop();
    await page.session.button("Save", ".content-column");
    await until(async () => (await page.status()).includes("paused"), "the Save failed");
    await page.line("NEWER"); await page.line("NEWEST");
    assertEquals((await page.view()).editor, `${SAME}KEPT\nNEWER\nNEWEST`);
  },

  async "a new note gets its address after its first Save while every check is lost, and the next Save works"({ page, disk }) {
    await page.load("/alpha/Same", "alphacanary"); await page.push("/_/new?vault=alpha");
    const shown = `[...document.querySelectorAll(".content-column button")].some(button => button.innerText.trim() === "Source" && button.getClientRects().length)`;
    await page.session.poll(shown); await page.session.button("Source", ".content-column"); await page.session.click(editor);
    await page.session.type("SAVED"); await page.quiet();
    page.checks.length = 0;
    await page.intercept((url, method) => method === "POST" && /\/_\/api\/notes\?/.test(url) ? "hold" : loseChecks(url));
    await page.session.button("Save", ".content-column");
    const release = await page.held();
    await page.toEnd(); await page.session.type(" NEWER"); await release();
    await page.session.poll(`location.pathname === "${prefix}/alpha/Untitled"`);
    const view = await page.view();
    assertEquals([view.editor, view.toasts, await disk("Untitled"), await page.status()], ["SAVED NEWER", [], "SAVED", ""]);
    await page.session.button("Save", ".content-column");
    await until(async () => await disk("Untitled") === "SAVED NEWER", "the newer text is on the disk");
    assertEquals(page.checks, []);
  },
};

// --- An editor that goes away leaves its text behind --------------------------

const rich = ".content-column .ProseMirror[contenteditable=true]";
/** Takes the app off the page with everything in it, past the rule that keeps it there. */
const remove = page => page.session.evaluate(`(async () => {
  const find = node => node?.component ? node.component.exposed?.setFailed ?? find(node.component.subTree) : Array.isArray(node?.children) ? node.children.reduce((found, child) => found ?? find(child), undefined) : undefined;
  find(document.querySelector("#app")._vnode)(); await new Promise(requestAnimationFrame);
  return !document.querySelector("[data-app-shell]");
})()`);
const draftOffered = `[...document.querySelectorAll(${JSON.stringify(top)})].some(dialog => dialog.innerText.includes("Draft Detected"))`;
const drafts = {
  async "text typed in Source right before the editor is removed is offered after a reload, and saves"({ page, disk }) {
    await page.load("/alpha/Same", "alphacanary"); await page.source();
    await page.line("FIRST"); await page.session.type(" NEWEST"); assertEquals(await remove(page), true);
    await page.load("/alpha/Same", "alphacanary"); await page.session.button("Edit", ".content-column");
    await page.session.poll(draftOffered); await page.session.button("Resume Draft", top);
    await page.session.poll(`document.querySelector(${JSON.stringify(editor)})?.innerText.includes("FIRST NEWEST")`);
    await page.session.button("Save", ".content-column");
    await until(async () => await disk("Same") === `${SAME}\nFIRST NEWEST`, "the draft is on the disk");
  },

  async "text typed in WYSIWYG right before the editor is removed is offered after a reload"({ page }) {
    await page.load("/alpha/Same", "alphacanary"); await page.session.button("Edit", ".content-column"); await page.session.button("WYSIWYG", ".content-column");
    await page.session.click(rich); await page.session.type("RICH"); assertEquals(await remove(page), true);
    await page.load("/alpha/Same", "alphacanary"); await page.session.button("Edit", ".content-column");
    await page.session.poll(draftOffered); await page.session.button("Resume Draft", top);
    await page.session.poll(`document.querySelector(${JSON.stringify(rich)})?.innerText.includes("RICH")`);
  },

  async "typing without a pause leaves a draft"({ page }) {
    await page.load("/alpha/Same", "alphacanary"); await page.source();
    const stored = () => page.session.evaluate(`Object.keys(sessionStorage).filter(key => key.includes("globnotes:draft") && !key.endsWith(":history")).map(key => JSON.parse(sessionStorage.getItem(key)).value)`);
    let words = 0, kept = [];
    await until(async () => { await page.session.type(`word${++words} `); kept = await stored(); return kept.length > 0; }, "a draft while typing goes on");
    const typed = SAME + Array.from({ length: words }, (_, index) => `word${index + 1} `).join("");
    assertEquals([kept.length, typed.startsWith(kept[0]), kept[0].startsWith(`${SAME}word1 word2 `)], [1, true, true]);
  },

  async "nothing is offered after Discard or a full Save"({ page }) {
    await page.load("/alpha/Same", "alphacanary"); await page.source();
    await page.session.type("GONE"); await page.session.button("Edit", ".content-column"); await page.answer("Discard");
    await page.shows("alphacanary"); await page.source(); await page.session.type("SAVED");
    await page.session.button("Save", ".content-column"); await page.quiet();
    await until(async () => await page.status() === "" && !await page.session.evaluate("!!window.onbeforeunload"), "the Save is done");
    await remove(page);
    await page.load("/alpha/Same", "SAVED"); await page.source();
    assertEquals([await page.session.evaluate(draftOffered), (await page.view()).editor], [false, `${SAME}SAVED`]);
  },
};

// --- The background check gets no answer ---------------------------------------

const isConfig = url => url.includes("/_/api/config?");
const shownButton = name => `[...document.querySelectorAll(".content-column button")].some(button => button.innerText.trim() === "${name}" && !button.disabled && button.getClientRects().length)`;
const session = {
  async "one 503 to the config: an editor with unsaved text has its vault back without a reload, and saves"({ page, baseUrl, disk }) {
    const { change } = await admin(baseUrl);
    await page.load("/alpha/Same", "alphacanary"); await page.source(); await page.session.type("KEPT");
    await page.session.evaluate("window.__sameDocument = true"); let asked = 0;
    await page.intercept(url => isConfig(url) && asked++ === 0 && "503"); await change();
    await until(() => asked > 1, "the config is asked again");
    await page.session.poll(shownButton("Save")); await page.quiet();
    await page.session.button("Save", ".content-column"); await until(async () => await disk("Same") === `${SAME}KEPT`, "all of it is on the disk");
    assertEquals([await page.session.evaluate("window.__sameDocument"), (await page.view()).toasts], [true, []]);
  },

  async "one 503 to the config: a Settings form keeps its edits, and saves"({ page, baseUrl }) {
    const { change, brandName } = await admin(baseUrl);
    await page.load("/alpha/Same", "alphacanary"); await openNativeSettings(page.session, "core:branding"); await fillNativeInput(page.session, "#brand-name", "Draft name"); await page.quiet();
    let asked = 0; await page.intercept(url => isConfig(url) && asked++ === 0 && "503"); await change();
    await until(() => asked > 1, "the config is asked again"); await page.session.poll(`document.querySelector("#brand-name")?.value === "Draft name"`); await page.quiet();
    assertEquals(await brandName(), null);
    await page.session.button("Save branding", "[data-settings-content]"); await until(async () => await brandName() === "Draft name", "the name is saved");
  },

  async "a restart whose first check meets a proxy's 503: the open note can be edited again"({ page, baseUrl, stop, start, disk }) {
    const { change } = await admin(baseUrl);
    await page.load("/alpha/Same", "alphacanary"); await page.session.evaluate("window.__sameDocument = true"); let refused = 0;
    await page.intercept(url => isConfig(url) && refused++ === 0 && "503"); await change();
    await until(() => refused > 0, "the page checks"); await stop(); await start();
    await page.session.poll(shownButton("Edit"));
    await page.source(); await page.session.type("AFTER"); await page.session.button("Save", ".content-column");
    await until(async () => await disk("Same") === `${SAME}AFTER`, "the text is on the disk"); assertEquals(await page.session.evaluate("window.__sameDocument"), true);
  },

  async "access withdrawn during the outage: nothing newer is shown, and the next answer takes the vault away"({ page, baseUrl, root }) {
    const { everybody, change } = await admin(baseUrl); await everybody("view");
    await page.load("/alpha/Same", "alphacanary"); let asked = 0;
    await page.session.evaluate(`window.__seen = ""; new MutationObserver(() => { window.__seen += document.body.innerText; }).observe(document.body, { childList: true, subtree: true, characterData: true }); true`);
    await page.intercept(url => isConfig(url) && ++asked && "503"); await change(); await until(() => asked > 1, "the page asks again");
    await everybody("none"); await Deno.writeTextFile(`${root}/alpha/Same.md`, "# Same\n\nnewercanary\n");
    page.checks.length = 0; await page.intercept(() => null);
    await until(() => page.checks.some(isConfig), "the config is answered"); await page.quiet();
    assertEquals(await page.session.evaluate(`[(window.__seen + document.body.innerHTML).includes("newercanary"), document.body.innerText.trim(), !!document.querySelector('[title="Search"]')]`), [false, "", false]);
  },
};

// --- Leaving unsaved text for a page that can't open ---------------------------

const question = `[...document.querySelectorAll(${JSON.stringify(top)})].some(dialog => /Save Changes|Unsaved changes/.test(dialog.innerText))`;
/** Fails if a question shows up, also for a moment. */
const watchQuestions = page => page.session.evaluate(`window.__asked = false; new MutationObserver(() => { window.__asked ||= ${question}; }).observe(document.body, { childList: true, subtree: true, characterData: true }); true`);
const leaving = {
  async "server stopped: a link asks nothing and the text stays; with the server back the same link asks, saves and opens"({ page, stop, start, disk }) {
    await page.load("/alpha/Same", "alphacanary"); await page.source(); await page.session.type("KEPT"); await page.quiet();
    await showSidebar(page.session); await page.session.click('[title="Pin sidebar"]'); const link = `a[href="${prefix}/alpha/Second"]`;
    await page.session.poll(`!!document.querySelector('${link}')`); await page.quiet();
    const before = await page.view(); await watchQuestions(page);
    await stop();
    await refused(page, () => page.session.click(link), before);
    assertEquals([await page.session.evaluate("window.__asked"), await page.status()], [false, ""]);
    await start();
    await page.session.click(link); await page.answer("Save"); await page.shows("secondcanary");
    assertEquals([(await page.view()).path, await disk("Same")], ["/alpha/Second", `${SAME}KEPT`]);
  },

  async "Back, two steps Back and another vault ask nothing while the check is lost; then Back asks and travels"({ page }) {
    await page.load("/alpha/Second", "secondcanary"); await page.push("/beta/Same"); await page.shows("betacanary"); await page.push("/alpha/Same"); await page.shows("alphacanary");
    const { position } = await page.view();
    await page.source(); await page.session.type("KEPT"); await page.quiet();
    const before = await page.view(), toBeta = before.position - position + 1; await watchQuestions(page);
    await page.intercept(loseChecks);
    for (const go of [() => page.back(toBeta), () => page.back(toBeta + 1), () => page.push("/beta/Same")]) await refused(page, go, before);
    assertEquals(await page.session.evaluate("window.__asked"), false);
    await page.clear();
    await page.back(toBeta); await page.answer("Discard"); await page.shows("betacanary");
    assertEquals([(await page.view()).path, (await page.view()).position], ["/beta/Same", position - 1]);
  },

  async "the vault selector in Settings asks nothing about a form while the other vault can't open"({ page }) {
    const { session } = page, form = `document.querySelector("#brand-name")?.value`;
    await page.load("/alpha/Same", "alphacanary"); await openNativeSettings(session, "core:branding"); await fillNativeInput(session, "#brand-name", "Draft name"); await page.quiet();
    const before = await page.view(), choose = async () => { await session.click("[data-settings-vault-scope]"); await session.click('[role=menu][aria-label="Manage vault settings"] [role=menuitem]:last-of-type'); };
    await watchQuestions(page); await page.intercept(loseChecks);
    await refused(page, choose, before);
    assertEquals([await session.evaluate(form), await session.evaluate("window.__asked")], ["Draft name", false]);
  },
};

const GUEST = new Set(["access withdrawn between the click and its check shows nothing of the new page",
  "access withdrawn during the outage: nothing newer is shown, and the next answer takes the vault away"]);

// --- The case ---------------------------------------------------------------

const VARIANTS = { pages, leaving, typing, drafts, session };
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
