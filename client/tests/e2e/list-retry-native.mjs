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
const NO_MATCH = "No matching notes.";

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
async function visit({ page, baseUrl, prefix }, path, text) {
  await page.session.goto(baseUrl + prefix + path);
  if (text) await page.shows(text);
  await page.session.evaluate("window.__opened = true; true");
}
const sameDocument = page => page.session.evaluate("window.__opened === true");

/** The visible status texts inside `place`, in order. */
const texts = place => `[...document.querySelectorAll(${JSON.stringify(`${place} [role=status]`)})].filter(element => element.getClientRects().length).map(element => element.innerText.trim())`;
const says = (page, place, expected) => page.session.poll(`JSON.stringify(${texts(place)}) === ${JSON.stringify(JSON.stringify(expected))}`);
const links = (page, place) => page.session.evaluate(`[...document.querySelectorAll(${JSON.stringify(`${place} a`)})].filter(element => element.getClientRects().length).map(element => element.innerText.trim())`);

const SWITCHER = ".switcher-results", SIDEBAR = "aside";
async function searchSwitcher(page, query) {
  await page.session.click('[title="Search"]'); await page.session.poll("document.activeElement?.tagName === 'INPUT'");
  await page.session.type(query);
}
async function filterSidebar(page, query) {
  await showSidebar(page.session); await page.session.click('aside [title="Filter"]');
  await page.session.poll(`document.activeElement?.placeholder === "Filter..."`); await page.session.type(query);
}
const row = (place, text) => `[...document.querySelectorAll(${JSON.stringify(`${place} li, ${place} a`)})].some(element => element.getClientRects().length && element.innerText.trim().startsWith(${JSON.stringify(text)}))`;

// --- One lost reply, then a healthy server -------------------------------------

const recovery = {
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
      const text = range.getBoundingClientRect(), around = element.closest("aside, ul, .content-column").getBoundingClientRect();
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
};

// --- The case ---------------------------------------------------------------

const VARIANTS = { recovery, texts: looks };
const { variant } = parseFixtureArguments("list-retry-native", Deno.args);
const artifacts = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS") ?? await Deno.makeTempDir({ prefix: "list-retry-native-" });
await Deno.mkdir(artifacts, { recursive: true });
const result = { outcomes: [], failures: [], diagnosticFailures: [] }, errors = [];
await fixtureScope(async scope => {
  const { value: build } = await scope.admit(() => repositoryBuild(scope, { required: true }));
  for (const name of variant ? [variant] : Object.keys(VARIANTS)) for (const [label, scenario] of Object.entries(VARIANTS[name])) {
    // Each scenario has its own server and browser, so one failure hides no other.
    await fixtureScope(async child => {
      const backend = await world(child, build, { empty: ["empty"] }), page = await open(child, backend);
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
