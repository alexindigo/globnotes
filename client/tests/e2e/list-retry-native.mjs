// SPDX-License-Identifier: LGPL-3.0-only
// A list of notes whose reply was lost says so, and comes back by itself: over
// ordinary HTTP, with a real server. Exactly the named replies are lost.
import { assertEquals } from "@std/assert";
import { repositoryBuild } from "../../../tests/helpers/completed_build.ts";
import { fixtureScope } from "./fixture-ownership.mjs";
import { captureNativeDiagnostics } from "./harness-helpers.mjs";
import { finalizeNativeCase, runWithNativeDiagnostics } from "./native-case-finalization.mjs";
import { parseFixtureArguments } from "./native-fixture-cases.mjs";
import { showSidebar } from "./sidebar-navigation-native.mjs";
import { open, world } from "./unsaved-outage-native.mjs";

const INDEX = {
  loading: "Loading the list of notes...",
  retrying: "The list of notes can't be loaded right now. Trying again...",
};
const NO_MATCH = "No matching notes.", NO_RESULTS = "No Results";
const SEARCH = "Search can't be reached right now. Trying again...";
const NOTES = "Your notes can't be loaded right now. Trying again...";

const tree = url => /\/_\/api\/tree\?/.test(url);
const level = path => url => tree(url) && new URL(url).searchParams.get("path") === path;
const search = url => /\/_\/api\/search\?/.test(url);
const recent = url => search(url) && new URL(url).searchParams.get("term") === "*";
const index = url => /\/_\/api\/note-index(\?|$)/.test(url);

/** Loses the first matching request and keeps back every later one: one lost
 * reply, and a page that asked again by itself. `page.release()` answers. */
async function loseOne(page, match, act) {
  let lost = false;
  await page.intercept(url => {
    if (!match(url)) return null;
    if (lost) return "hold";
    lost = true;
    return "drop";
  });
  await act();
  await page.asked();
}

/** Opens a page without waiting for its lists. The mark is gone after a reload. */
async function visit({ page }, path, text) {
  await page.visit(path, text);
  await page.session.evaluate("window.__opened = true; true");
}
const sameDocument = page => page.session.evaluate("window.__opened === true");

/** The visible status texts inside `place`, in order. */
const texts = place => `[...document.querySelectorAll(${JSON.stringify(`${place} [role=status]`)})].filter(element => element.getClientRects().length).map(element => element.innerText.trim())`;
const says = (page, place, expected) => page.session.poll(`JSON.stringify(${texts(place)}) === ${JSON.stringify(JSON.stringify(expected))}`);
const links = (page, place) => page.session.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${place} a`)})].filter(element => element.getClientRects().length).map(element => element.innerText.trim())`);

const SWITCHER = ".switcher-results", SIDEBAR = "aside", PAGE = ".content-column";
async function searchSwitcher(page, query) {
  await page.session.click('[title="Search"]'); await page.session.poll("document.activeElement?.tagName === 'INPUT'");
  await page.session.type(query);
}
async function filterSidebar(page, query) {
  await showSidebar(page.session); await page.session.click('aside [title="Filter"]');
  await page.session.poll(`document.activeElement?.placeholder === "Filter..."`); await page.session.type(query);
}
/** Folders and notes under Files, as they are listed. */
const rows = page => page.session.evaluate(`[...document.querySelectorAll("aside section:last-child > div")].filter(element => element.getClientRects().length).map(element => element.innerText.trim())`);
const chevron = (page, folder) => page.session.evaluate(`[...document.querySelectorAll("aside button")].find(button => button.innerText.trim() === ${JSON.stringify(folder)}).querySelector("svg").innerHTML`);
const row = (place, text) => `[...document.querySelectorAll(${JSON.stringify(`${place} li, ${place} a`)})].some(element => element.getClientRects().length && element.innerText.trim().startsWith(${JSON.stringify(text)}))`;

// --- One lost reply, then a healthy server -------------------------------------

const readers = {
  async "the quick switcher doesn't deny a note while the index is missing, then finds it"(f) {
    const { page } = f;
    await loseOne(page, index, () => visit(f, "/alpha/Same", "alphacanary"));
    await searchSwitcher(page, "Second");
    await says(page, SWITCHER, [INDEX.retrying]);
    await page.release();
    await page.session.poll(row(SWITCHER, "Second"));
    assertEquals([await page.session.evaluate(texts(SWITCHER)), await sameDocument(page)], [[], true]);
  },

  async "the quick switcher says that it is loading, and \"no match\" only after an answer"(f) {
    const { page } = f;
    await page.intercept(url => index(url) && "hold");
    await visit(f, "/alpha/Same", "alphacanary");
    await searchSwitcher(page, "nowhere");
    await says(page, SWITCHER, [INDEX.loading]);
    await page.asked(); await page.release();
    await says(page, SWITCHER, [NO_MATCH]);
  },

  async "the filter in the sidebar says that the index is missing, then finds the note"(f) {
    const { page } = f;
    await page.intercept(url => index(url) && "drop");
    await visit(f, "/alpha/Same", "alphacanary");
    await filterSidebar(page, "Second");
    await says(page, SIDEBAR, [INDEX.retrying]);
    await page.clear();
    await page.session.poll(row(SIDEBAR, "Second"));
    assertEquals([await page.session.evaluate(texts(SIDEBAR)), await links(page, SIDEBAR), await sameDocument(page)], [[], ["Second"], true]);
  },
};

const sidebar = {
  async "the folders in the sidebar say that they are missing, then appear"(f) {
    const { page } = f;
    await loseOne(page, level(""), () => visit(f, "/alpha/Same", "alphacanary"));
    await showSidebar(page.session);
    await says(page, SIDEBAR, [NOTES]);
    await page.release();
    await page.session.poll(row(SIDEBAR, "Second"));
    assertEquals([await page.session.evaluate(texts(SIDEBAR)), await rows(page), await sameDocument(page)], [[], ["Folder", "Same", "Second"], true]);
  },

  async "Recent in the sidebar says that it is missing, then appears"(f) {
    const { page } = f;
    await visit(f, "/alpha/Same", "alphacanary"); await showSidebar(page.session); await page.session.poll(row(SIDEBAR, "Second")); await page.quiet();
    await loseOne(page, recent, () => page.session.click('aside [title="Recent notes"]'));
    await says(page, SIDEBAR, [NOTES]);
    await page.release();
    await page.session.poll(`document.querySelectorAll('aside section:first-child a').length === 3`);
    assertEquals([await page.session.evaluate(texts(SIDEBAR)), await sameDocument(page)], [[], true]);
  },

  async "a folder stays closed while its notes are missing, then opens with them"(f) {
    const { page } = f;
    await visit(f, "/alpha/Same", "alphacanary"); await showSidebar(page.session); await page.session.poll(row(SIDEBAR, "Second")); await page.quiet();
    const closed = await chevron(page, "Folder");
    await loseOne(page, level("Folder"), () => page.session.click("aside button", { text: "Folder" }));
    assertEquals([await rows(page), await chevron(page, "Folder"), await page.session.evaluate(texts(SIDEBAR))], [["Folder", "Same", "Second"], closed, []]);
    await page.release();
    await page.session.poll(row(SIDEBAR, "Inside"));
    assertEquals([await rows(page), await chevron(page, "Folder") === closed], [["Folder", "Inside", "Same", "Second"], false]);
  },

  async "the notes in the sidebar stay while their refresh is lost, and the new one appears"(f) {
    const { page, root } = f;
    await visit(f, "/alpha/Same", "alphacanary"); await showSidebar(page.session); await page.session.poll(row(SIDEBAR, "Second")); await page.quiet();
    await page.session.evaluate(`window.__fewest = document.querySelectorAll("aside a").length; window.__said = [];
      new MutationObserver(() => { const now = [...document.querySelectorAll("aside a")]; window.__fewest = Math.min(window.__fewest, now.length); window.__said.push(...${texts(SIDEBAR)}); })
        .observe(document.querySelector("aside"), { childList: true, subtree: true, characterData: true }); true`);
    await loseOne(page, level(""), () => Deno.writeTextFile(`${root}/alpha/Third.md`, "# Third\n"));
    assertEquals([await rows(page), await page.session.evaluate(texts(SIDEBAR))], [["Folder", "Same", "Second"], []]);
    await page.release();
    await page.session.poll(row(SIDEBAR, "Third"));
    // Two notes and the folder's own link were there all the time.
    assertEquals(await page.session.evaluate("[window.__fewest, window.__said]"), [3, []]);
  },

  async "another vault's notes never stand under the old ones, and its open folder is open"(f) {
    const { page } = f;
    await visit(f, "/beta/Same", "betacanary"); await showSidebar(page.session); await page.session.click('[title="Pin sidebar"]');
    await page.session.click("aside button", { text: "Folder" }); await page.session.poll(row(SIDEBAR, "Betanote"));
    await page.push("/alpha/Same"); await page.shows("alphacanary"); await showSidebar(page.session); await page.session.poll(row(SIDEBAR, "Second")); await page.quiet();
    await page.intercept(url => tree(url) && "hold");
    await page.push("/beta/Same"); await page.shows("betacanary"); await page.asked();
    assertEquals([await rows(page), await page.session.evaluate(texts(SIDEBAR))], [[], []]);
    await page.release();
    await page.session.poll(row(SIDEBAR, "Betanote"));
    assertEquals(await rows(page), ["Folder", "Betanote", "Same"]);
  },
};

const pages = {
  async "Home says that its notes are missing, then shows them"(f) {
    const { page } = f;
    await visit(f, "/alpha/Same", "alphacanary"); await page.recordToasts(); await page.quiet();
    await loseOne(page, search, () => page.push("/alpha/"));
    await says(page, PAGE, [NOTES]);
    await page.release();
    await page.session.poll(row(PAGE, "Second"));
    assertEquals([await page.session.evaluate(texts(PAGE)), (await page.view()).toasts, await sameDocument(page)], [[], [], true]);
  },

  async "search says that it can't be reached, then shows the results"(f) {
    const { page } = f;
    await visit(f, "/alpha/Same", "alphacanary"); await page.recordToasts(); await page.quiet();
    await loseOne(page, search, () => page.push("/_/search?term=secondcanary&vault=alpha"));
    await says(page, PAGE, [SEARCH]);
    await page.release();
    await page.session.poll(row(PAGE, "Second"));
    assertEquals([await page.session.evaluate(texts(PAGE)), (await page.view()).toasts, await sameDocument(page)], [[], [], true]);
  },

  async "a vault without notes and a search without a match still say so"(f) {
    const { page } = f;
    await visit(f, "/empty/"); await page.session.poll(`document.querySelector(".content-column")?.innerText.includes("No notes yet")`);
    await showSidebar(page.session); await page.quiet();
    assertEquals([await rows(page), await page.session.evaluate(texts(SIDEBAR))], [[], []]);
    await page.session.click('[title="Close sidebar"]');
    await searchSwitcher(page, "nowhere"); await says(page, SWITCHER, [NO_MATCH]);
    await visit(f, "/_/search?term=nowhere&vault=alpha"); await says(page, PAGE, [NO_RESULTS]);
  },

  async "Home and the sidebar are right after the server was stopped and started again"(f) {
    const { page, root } = f;
    await visit(f, "/alpha/Same", "alphacanary"); await showSidebar(page.session); await page.session.click('[title="Pin sidebar"]'); await page.quiet();
    await page.intercept(url => (search(url) || tree(url)) && "hold");
    await visit(f, "/alpha/"); await page.asked(search); await page.asked(tree);
    await f.stop(); await page.release();
    await says(page, PAGE, [NOTES]); await says(page, SIDEBAR, [NOTES]);
    await Deno.writeTextFile(`${root}/alpha/Third.md`, "# Third\n");
    await f.start();
    await page.session.poll(`${row(PAGE, "Third")} && ${row(SIDEBAR, "Third")}`);
    assertEquals([await rows(page), await page.session.evaluate(texts("body")), await sameDocument(page)], [["Folder", "Same", "Second", "Third"], [], true]);
  },
};

// --- What each place says meanwhile ----------------------------------------------

const VIEWS = [["desktop", 1280, 900], ["phone", 360, 800]].flatMap(([device, width, height]) => ["light", "dark"].map(theme => ({ device, width, height, theme })));
const settle = "document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))))";

/** Every text is complete and inside its place, in each size and theme. */
async function look({ page, artifacts }, name, place, expected) {
  const { session } = page;
  for (const { device, width, height, theme } of VIEWS) {
    await session.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await session.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    await session.poll(`document.documentElement.style.colorScheme === "${theme}"`);
    await says(page, place, expected); await session.evaluate(settle);
    const outside = await session.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${place} [role=status]`)})].filter(element => element.getClientRects().length).filter(element => {
      const range = document.createRange(); range.selectNodeContents(element);
      const text = range.getBoundingClientRect(), around = (element.closest("aside, ul") ?? document.documentElement).getBoundingClientRect();
      return text.left < Math.max(0, around.left) || text.right > Math.min(innerWidth, around.right) || getComputedStyle(element).textOverflow === "ellipsis";
    }).map(element => element.innerText)`);
    assertEquals([name, device, theme, outside], [name, device, theme, []]);
    const { data } = await session.send("Page.captureScreenshot", { format: "png" });
    await Deno.writeFile(`${artifacts}/${name}-${device}-${theme}.png`, Uint8Array.from(atob(data), char => char.charCodeAt(0)), { createNew: true });
  }
  await session.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
}

const looks = {
  async "the quick switcher's text is complete in every size and theme"(f) {
    await f.page.intercept(url => index(url) && "drop");
    await visit(f, "/alpha/Same", "alphacanary"); await searchSwitcher(f.page, "Second");
    await look(f, "switcher", SWITCHER, [INDEX.retrying]);
  },

  async "the sidebar filter's text is complete in every size and theme"(f) {
    await f.page.intercept(url => index(url) && "drop");
    await visit(f, "/alpha/Same", "alphacanary"); await filterSidebar(f.page, "Second");
    await look(f, "sidebar-filter", SIDEBAR, [INDEX.retrying]);
  },

  async "the sidebar's texts are complete in every size and theme"(f) {
    const { page } = f;
    await visit(f, "/alpha/Same", "alphacanary"); await showSidebar(page.session); await page.quiet();
    await page.session.click('aside [title="Recent notes"]'); await page.quiet();
    await page.intercept(url => (tree(url) || recent(url)) && "drop");
    await visit(f, "/alpha/Same", "alphacanary");
    await look(f, "sidebar", SIDEBAR, [NOTES, NOTES]);
  },

  async "the texts of Home and search are complete in every size and theme"(f) {
    await f.page.intercept(url => search(url) && "drop");
    await visit(f, "/alpha/"); await look(f, "home", PAGE, [NOTES]);
    await visit(f, "/_/search?term=canary&vault=alpha"); await look(f, "search", PAGE, [SEARCH]);
  },
};

// --- The case ---------------------------------------------------------------

const VARIANTS = { index: readers, sidebar, pages, texts: looks };
const { variant } = parseFixtureArguments("list-retry-native", Deno.args);
const artifacts = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS") ?? await Deno.makeTempDir({ prefix: "list-retry-native-" });
await Deno.mkdir(artifacts, { recursive: true });
const result = { outcomes: [], failures: [], diagnosticFailures: [] }, errors = [];
await fixtureScope(async scope => {
  const { value: build } = await scope.admit(() => repositoryBuild(scope, { required: true }));
  for (const name of variant ? [variant] : Object.keys(VARIANTS)) for (const [label, scenario] of Object.entries(VARIANTS[name])) {
    // Each scenario has its own server and browser, so one failure hides no other.
    await fixtureScope(async child => {
      const backend = await world(child, build, { empty: ["empty"],
        notes: { "alpha/Folder/Inside": "# Inside\n", "beta/Folder/Betanote": "# Betanote\n" } }), page = await open(child, backend);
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
