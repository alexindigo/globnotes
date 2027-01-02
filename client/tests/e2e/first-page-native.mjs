// SPDX-License-Identifier: LGPL-3.0-only
// The first page of a document opens by itself once the server answers: over
// ordinary HTTP, with a real server that is stopped, or exactly one lost reply.
import { assertEquals } from "@std/assert";
import { repositoryBuild } from "../../../tests/helpers/completed_build.ts";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { fixtureScope } from "./fixture-ownership.mjs";
import { captureNativeDiagnostics } from "./harness-helpers.mjs";
import { finalizeNativeCase, runWithNativeDiagnostics } from "./native-case-finalization.mjs";
import { parseFixtureArguments } from "./native-fixture-cases.mjs";
import { openNativeSettings } from "./settings-access-native.mjs";
import { showSidebar } from "./sidebar-navigation-native.mjs";
import { open, world } from "./unsaved-outage-native.mjs";

const WAITING = "globnotes can't be reached right now. Trying again...";
const check = name => url => new RegExp(`/_/api/${name}(\\?|$)`).test(url);
const isCheck = url => ["auth-check", "vaults", "config"].some(name => check(name)(url));
const says = text => `!document.querySelector("[data-app-shell]") && document.body.innerText.trim() === ${JSON.stringify(text)}`;
/** Marks this document, so that a reload is seen. */
const mark = page => page.session.evaluate("window.__sameDocument = true; window.__entries = history.length; true");
const sameDocument = page => page.session.evaluate("[window.__sameDocument === true, history.length === window.__entries]");

/** Loads `path` in a new document, without waiting for its page. */
const visit = ({ page, baseUrl }, path) => page.session.goto(`${baseUrl}/notes${path}`);

/** Starts the server while the next try is kept back, so that the page finds it
 * however long the start takes: each lost try doubles the wait for the next. */
async function startForNextTry({ page, start }) {
  await page.intercept(url => isCheck(url) && "hold"); await page.asked();
  await start(); await page.release();
}

/** Loses the first matching request and keeps back every later one. */
function loseOne(page, match) {
  let lost = false;
  return page.intercept(url => { if (!match(url)) return null; if (lost) return "hold"; lost = true; return "drop"; });
}

const start = Object.fromEntries(["auth-check", "vaults", "config"].map(name => [`${name} lost once: the message, then the note at its line, in the same document`, async f => {
  const { page } = f;
  await loseOne(page, check(name));
  await visit(f, "/alpha/Same#view:L3");
  await page.session.poll(says(WAITING)); await mark(page); await page.recordToasts();
  await page.asked(check(name)); assertEquals(await page.session.evaluate(says(WAITING)), true);
  await page.release(); await page.shows("alphacanary"); await page.quiet();
  const { path, app, toasts } = await page.view();
  assertEquals([path, app, toasts, await sameDocument(page), await page.session.evaluate("document.title")], ["/alpha/Same#view:L3", true, [], [true, true], "Same - globnotes"]);
}]));
start["the server stops after the page was sent, and starts again: the note opens by itself"] = async f => {
  const { page } = f;
  await page.intercept(url => check("auth-check")(url) && "hold");
  await visit(f, "/alpha/Same"); await page.asked(); await mark(page);
  await f.stop(); await page.release();
  await page.session.poll(says(WAITING));
  await startForNextTry(f); await page.shows("alphacanary");
  assertEquals([(await page.view()).path, await sameDocument(page)], ["/alpha/Same", [true, true]]);
  // Everything in the app works, not only the note.
  await openNativeSettings(page.session, "core:account");
};

const later = {
  async "logging out with the server down leaves nothing of the vault, and the sign-in page opens by itself"(f) {
    const { page } = f, left = `[Object.keys(sessionStorage).filter(key => /token/i.test(key)).length, document.title, ["canary", "Same", "Second", "alpha", "beta"].filter(word => document.body.outerHTML.includes(word))]`;
    await page.load("/alpha/Same", "alphacanary"); await openNativeSettings(page.session, "core:account"); await page.quiet();
    await f.stop();
    await page.session.click("button", { text: "Log out" });
    await page.session.poll(says(WAITING)); await mark(page);
    assertEquals(await page.session.evaluate(left), [0, "globnotes", []]);
    // Also after another try.
    const tries = page.checks.length; await waitUntil(() => page.checks.length > tries + 1 ? done() : pending(page.checks.length), { label: "it is tried again", intervalMs: 25 });
    assertEquals([await page.session.evaluate(says(WAITING)), await page.session.evaluate(left)], [true, [0, "globnotes", []]]);
    await startForNextTry(f);
    await page.session.poll("!!document.querySelector('#identity-login-name')"); await page.quiet();
    const shown = await page.session.evaluate(`[location.pathname + location.search, document.querySelectorAll("[role=dialog]").length, ["alphacanary", "Same", "Second"].filter(word => document.body.outerHTML.includes(word)), window.__sameDocument]`);
    assertEquals(shown, ["/notes/_/login", 0, [], true]);
    await page.signIn(); await page.push("/alpha/Second"); await page.shows("secondcanary");
    await openNativeSettings(page.session, "core:account");
  },

  async "a page that was refused over an open one is not opened later"(f) {
    const { page, root } = f;
    await page.load("/alpha/Same", "alphacanary"); await showSidebar(page.session); await page.session.click('[title="Pin sidebar"]'); await page.quiet();
    await f.stop(); await page.push("/alpha/Second");
    await waitUntil(async () => (await page.view()).toasts.length ? done() : pending({}), { label: "the refusal is said", intervalMs: 25 });
    const before = await page.view();
    await Deno.writeTextFile(`${root}/alpha/Third.md`, "# Third\n"); await f.start();
    // The open page has heard from the server again, and has nothing left to ask.
    await page.session.poll(`!!document.querySelector('a[href$="/alpha/Third"]')`); await page.quiet();
    assertEquals(await page.view(), before);
  },
};

// --- The code of a page -----------------------------------------------------------

const CODE_MISSING = "That page can't be opened right now. Please try again, or reload this page.";
const code = {
  async "code that is missing: the page stays and says so, and the same link works once it is there"({ page }) {
    await page.load("/alpha/Same", "alphacanary"); const before = await page.view();
    await page.intercept(url => /SearchResults[^/]*\.js$/.test(url) && "404", "*/assets/*");
    const search = () => page.push("/_/search?term=secondcanary&vault=alpha"); await search();
    await waitUntil(async () => (await page.view()).toasts.length ? done() : pending({}), { label: "the refusal is said", intervalMs: 25 });
    assertEquals(await page.view(), { ...before, toasts: [CODE_MISSING] });
    await page.clear(); await search();
    await page.session.poll(`location.pathname.endsWith("/_/search") && document.querySelector(".content-column")?.innerText.includes("Second")`);
  },
  async "code that is lost on the first load: the message, then the note in the same document"(f) {
    const { page } = f; let down = true;
    await page.intercept(url => down && /Note[^/]*\.js$/.test(url) && "drop", "*/assets/*");
    await visit(f, "/alpha/Same"); await page.session.poll(says(WAITING)); await mark(page); down = false;
    await page.shows("alphacanary"); assertEquals(await sameDocument(page), [true, true]);
  },
};

// --- The texts ------------------------------------------------------------------

const VIEWS = [["desktop", 1280, 900], ["phone", 360, 740]].flatMap(([device, width, height]) => ["light", "dark"].map(theme => ({ device, width, height, theme })));
const settle = "document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))";

/** `text` is complete inside the element that holds it, and that is on the screen, in each size and theme. */
async function look({ page, artifacts }, name, { text, holder, before = async () => {} }) {
  const { session } = page;
  for (const { device, width, height, theme } of VIEWS) {
    await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await session.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    await session.poll(`document.documentElement.style.colorScheme === "${theme}"`);
    await before();
    const held = `[...document.querySelectorAll(${JSON.stringify(holder)})].findLast(element => element.innerText.trim() === ${JSON.stringify(text)})`;
    await session.poll(`!!${held}`); await session.evaluate(settle); await session.evaluate(`Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {}))).then(() => true)`);
    const inside = await session.evaluate(`(() => { const element = ${held}, range = document.createRange(); range.selectNodeContents(element);
      const text = range.getBoundingClientRect(), box = element.getBoundingClientRect();
      return [text.left >= box.left - 1, text.right <= box.right + 1, text.top >= box.top - 1, text.bottom <= box.bottom + 1, box.left >= 0, box.right <= innerWidth, box.top >= 0, box.bottom <= innerHeight, document.documentElement.scrollWidth <= innerWidth]; })()`);
    assertEquals([name, device, theme, inside], [name, device, theme, Array(9).fill(true)]);
    const { data } = await session.send("Page.captureScreenshot", { format: "png" });
    await Deno.writeFile(`${artifacts}/${name}-${device}-${theme}.png`, Uint8Array.from(atob(data), char => char.charCodeAt(0)), { createNew: true });
  }
}
const texts = {
  async "what is said about a note, a long name and missing code is complete in every size and theme"(f) {
    const { page } = f, long = `A "quoted" name ${"withoutanybreak".repeat(8)}`, holder = "[role=alert]";
    const refuse = address => async () => { await page.session.evaluate(`document.querySelector("#app").__vue_app__.config.globalProperties.$toast.removeAllGroups(); true`); await page.session.poll(`!document.querySelector("${holder}")`); await page.push(address); };
    await page.load("/alpha/Same", "alphacanary"); await page.intercept(url => isCheck(url) && "drop");
    await look(f, "note", { text: `"Second" can't be opened right now. Please try again.`, holder, before: refuse("/alpha/Second") });
    await look(f, "long-name", { text: `"${long}" can't be opened right now. Please try again.`, holder, before: refuse(`/alpha/Folder/${encodeURIComponent(long)}`) });
    await page.clear(); await page.intercept(url => /SearchResults[^/]*\.js$/.test(url) && "404", "*/assets/*");
    await look(f, "code", { text: CODE_MISSING, holder, before: refuse("/_/search?term=secondcanary&vault=alpha") });
  },

  async "the first load's message is complete in every size and theme"(f) {
    await f.page.intercept(url => isCheck(url) && "drop");
    await visit(f, "/alpha/Same"); await look(f, "first-load", { text: WAITING, holder: "[role=status]" });
  },
};

// --- The case ---------------------------------------------------------------

const VARIANTS = { start, later, code, texts };
const { variant } = parseFixtureArguments("first-page-native", Deno.args);
const artifacts = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS") ?? await Deno.makeTempDir({ prefix: "first-page-native-" });
await Deno.mkdir(artifacts, { recursive: true });
const result = { outcomes: [], failures: [], diagnosticFailures: [] }, errors = [];
await fixtureScope(async scope => {
  const { value: build } = await scope.admit(() => repositoryBuild(scope, { required: true }));
  for (const name of variant ? [variant] : Object.keys(VARIANTS)) for (const [label, scenario] of Object.entries(VARIANTS[name])) {
    // Each scenario has its own server and browser, so one failure hides no other.
    await fixtureScope(async child => {
      const backend = await world(child, build), page = await open(child, backend);
      await runWithNativeDiagnostics(async () => {
        await page.signIn();
        await scenario({ page, artifacts, ...backend });
        assertEquals(page.session.errors, []);
        result.outcomes.push(label);
      }, { screenshot: () => captureNativeDiagnostics(page.session, { imagePaths: [`${artifacts}/failure-${errors.length + 1}.png`] }) },
      (_error, failures) => result.diagnosticFailures.push(...failures));
    }).catch(error => { result.failures.push(`${label}: ${error}`); errors.push(error); });
  }
});
await finalizeNativeCase({ error: errors[0], report: () => Deno.writeTextFile(`${artifacts}/result.json`, JSON.stringify(result, null, 2), { createNew: true }) });
console.log(JSON.stringify(result, null, 2));
if (errors.length) throw new AggregateError(errors, `${errors.length} scenarios failed`);
