// SPDX-License-Identifier: LGPL-3.0-only
// A note whose request was on its way when the server stopped. The server is
// started again and the note appears by itself, without a reload.
import { assertEquals } from "@std/assert";
import { bootServer } from "../../../tests/helpers/boot.ts";
import { repositoryBuild } from "../../../tests/helpers/completed_build.ts";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { fixtureScope } from "./fixture-ownership.mjs";
import { applicationServer, bindAddress, httpOrigin } from "./http-origin.mjs";
import { finalizeNativeCase } from "./native-case-finalization.mjs";
import { nativeSession } from "./native-cdp-session.mjs";
import { signInNative } from "./settings-access-native.mjs";

const login = "alex", password = "read-retry-fixture-password";

/** One fixed address for the browser across server restarts. A plain TCP pipe,
 * so a stopped server is a lost connection and never somebody else's reply. */
function fixedAddress() {
  const listener = Deno.listen({ hostname: bindAddress(), port: 0 });
  const open = new Set();
  let port = null;
  async function pipe(browser) {
    open.add(browser);
    let server;
    try {
      if (port === null) return;
      server = await Deno.connect({ hostname: bindAddress(), port });
      open.add(server);
      await Promise.allSettled([browser.readable.pipeTo(server.writable), server.readable.pipeTo(browser.writable)]);
    } catch { /* The server is gone: the browser's connection closes below. */ } finally {
      for (const connection of [browser, server]) {
        open.delete(connection);
        try { connection?.close(); } catch { /* already closed by its pipe */ }
      }
    }
  }
  const serving = (async () => { for await (const browser of listener) void pipe(browser); })().catch(() => {});
  return {
    baseUrl: httpOrigin(listener.addr.port),
    lead(server) { port = server?.port ?? null; },
    async close() {
      listener.close();
      for (const connection of open) { try { connection.close(); } catch { /* already closed */ } }
      await serving;
    },
  };
}

/** Holds every browser request to `path` until release; `quiet` waits until
 * the page has asked for it, shows `asked`, and nothing else is on its way. */
async function holdRequests(session, path) {
  const held = new Set(), open = new Map();
  const streams = ["/_/api/changes", "/_/api/plugin-host/events"];
  const counted = request => ![`/_/api/${path}`, ...streams].includes(new URL(request.url).pathname);
  const stop = session.page.onEvent(({ method, params }) => {
    if (method === "Fetch.requestPaused") held.add(params.requestId);
    if (method === "Network.requestWillBeSent" && counted(params.request)) open.set(params.requestId, { url: params.request.url, document: params.loaderId });
    // A page that was left reports no end for its requests.
    if (method === "Page.frameNavigated" && !params.frame.parentId) for (const [id, request] of open) if (request.document !== params.frame.loaderId) open.delete(id);
    if (method === "Network.loadingFinished" || method === "Network.loadingFailed") open.delete(params.requestId);
  });
  await session.send("Fetch.enable", { patterns: [{ urlPattern: `*/_/api/${path}\\?*`, requestStage: "Request" }] });
  return {
    quiet: asked => waitUntil(async () => await session.evaluate(asked) && held.size && !open.size
      ? done() : pending({ held: held.size, open: [...open.values()].map(request => request.url) }), { label: `only ${path} is on its way`, intervalMs: 50 }),
    async release() {
      for (const requestId of held) await session.send("Fetch.continueRequest", { requestId });
      await session.send("Fetch.disable");
      stop();
    },
  };
}

const text = selector => `document.querySelector(${JSON.stringify(selector)})?.innerText.trim()`;
const render = {
  route: "/Note", title: "Note",
  asked: `document.querySelector(".toast-viewer")?.getAttribute("aria-busy") === "true"`,
  waiting: `${text(".toast-viewer .render-error[role=status]")} === "This note can't be shown right now. Trying again..."`,
  shown: `!!${text(".toast-viewer")}?.includes("note canary")`,
};
const load = {
  asked: `!document.querySelector(".toast-viewer, .cm-content")`,
  waiting: `!!${text(".content-column")}?.includes("This note can't be loaded right now. Trying again...")`,
};
// The page itself says what happens; no toast asks the person to try again.
const TOAST = `document.body.innerText.includes("Unknown Error")`;
const STEPS = [
  { name: "render", path: "render/Note", ...render },
  { name: "plugin-list", path: "plugin-host", ...render },
  { name: "note-in-view", path: "notes/View", route: "/View#view:L3", title: "View", ...load,
    shown: `${text(".toast-viewer .line-highlight")} === "view canary"` },
  { name: "note-in-source", path: "notes/Source", route: "/Source#source:L3", title: "Source", ...load,
    shown: `${text(".cm-activeLine")} === "source canary" && location.hash === "#source:L3"` },
];

async function exercise({ session, address, launch, stopServer, artifacts, result }) {
  const shot = async name => {
    const { data } = await session.send("Page.captureScreenshot", { format: "png" });
    await Deno.writeFile(`${artifacts}/${name}.png`, Uint8Array.from(atob(data), char => char.charCodeAt(0)));
  };
  await signInNative(session, { baseUrl: address.baseUrl }, { login, password });
  for (const step of STEPS) {
    const hold = await holdRequests(session, step.path);
    await session.goto(address.baseUrl + step.route);
    await hold.quiet(step.asked);
    await session.evaluate(`window.__opened = ${JSON.stringify(step.name)}; true`);
    await stopServer();
    await hold.release();
    await session.poll(step.waiting);
    assertEquals(await session.evaluate(TOAST), false);
    await shot(`${step.name}-waiting`);
    await launch();
    await session.poll(step.shown);
    await shot(`${step.name}-shown`);
    const page = await session.evaluate("({ opened: window.__opened, title: document.title, secure: isSecureContext, host: location.hostname, failed: !!document.querySelector('.render-error'), toast: " + TOAST + " })");
    assertEquals(page, { opened: step.name, title: `${step.title} - globnotes`, secure: false, host: new URL(address.baseUrl).hostname, failed: false, toast: false });
    result.outcomes.push(`${step.name}: the note came back in the page that lost its reply`);
  }
  assertEquals(session.errors, []);
}

const artifacts = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS") ?? await Deno.makeTempDir({ prefix: "read-retry-native-" });
await Deno.mkdir(artifacts, { recursive: true });
const result = { outcomes: [] };
let primary;
try {
  await fixtureScope(async scope => {
    const { value: root } = await scope.acquire(() => Deno.makeTempDir({ prefix: "read-retry-native-" }), path => Deno.remove(path, { recursive: true }));
    await Deno.mkdir(`${root}/globnotes`);
    for (const name of ["Note", "View", "Source"]) await Deno.writeTextFile(`${root}/globnotes/${name}.md`, `# ${name}\n\n${name.toLowerCase()} canary\n`);
    const { value: build } = await scope.admit(() => repositoryBuild(scope, { required: true }));
    const { value: address } = await scope.acquire(fixedAddress, owned => owned.close());
    let server = null;
    const stopServer = async () => { const old = server; server = null; address.lead(null); await old?.close(); };
    await scope.acquire(() => null, stopServer);
    const launch = async () => {
      server = await bootServer({ GLOBNOTES__VAULTS_BASEPATH: root, GLOBNOTES_GLOBNOTES_PATH: `${root}/globnotes`, GLOBNOTES_GLOBNOTES_ADMIN: login,
        GLOBNOTES__ACCOUNTS_FIRST_LOGIN: login, GLOBNOTES__ACCOUNTS_FIRST_PASSWORD: password }, { ...applicationServer(), preserveVaultDeclarations: true, build });
      address.lead(server);
    };
    await launch();
    const { value: session } = await scope.acquire(() => nativeSession({ port: Number(Deno.env.get("CDP_PORT") ?? 9335) }), page => page.close());
    try { await exercise({ session, address, launch, stopServer, artifacts, result }); }
    catch (error) {
      result.page = await session.evaluate("({ href: location.href, text: document.body.innerText })").catch(String);
      result.events = session.events;
      throw error;
    }
  });
} catch (error) {
  primary = error;
  result.failure = String(error);
  throw error;
} finally {
  await finalizeNativeCase({ error: primary, report: () => Deno.writeTextFile(`${artifacts}/result.json`, JSON.stringify(result, null, 2), { createNew: true }) });
}
