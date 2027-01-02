// SPDX-License-Identifier: LGPL-3.0-only
// Turning a plugin on or off, or changing its code, changes its styles in the
// pages that are already open, an Admin's and a reader's, without a reload.
import { assertEquals } from "@std/assert";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { instancePlugins, nativeAccountScenario } from "./config-fixture.mjs";
import { nativeFixtureAdmin } from "./harness-helpers.mjs";
import { runCase } from "./legacy-fixture.mjs";
import { nativeSession } from "./native-cdp-session.mjs";
import { withNativeMutationReceipt } from "./native-mutation-receipt.mjs";
import { openNativeSettings, signInNative } from "./settings-access-native.mjs";

const id = "probe-styles";
const pluginSwitch = `[data-plugin-inventory-id="${id}"] [role="switch"]`;
const css = width => `.toast-viewer { outline: ${width} solid rgb(1, 2, 3); }\n`;
// Nothing listens there: only what the styles import is missing. A browser
// follows an @import only at the start, so the built-in styles are off here.
const builtIn = ["globnotes-callout", "globnotes-properties"];
const missing = "http://globnotes.test:9/missing.css";
const outline = `(() => {
  const note = document.querySelector(".toast-viewer");
  if (!note) return false;
  const { outlineStyle, outlineWidth } = getComputedStyle(note);
  return outlineStyle === "none" ? "none" : outlineWidth;
})()`;

/** What a page asked for: the plugin styles, what they import, and its catalog. */
function observeRequests(session, baseUrl) {
  const seen = { styles: [], imports: 0, catalogs: 0 };
  session.page.onEvent(({ method, params }) => {
    if (method === "Network.requestWillBeSent") {
      const { url } = params.request;
      if (url.split("?")[0] === `${baseUrl}/_/plugins.css`) seen.styles.push(url);
      if (url === missing) seen.imports++;
    }
    if (method === "Network.responseReceived" && params.response.url.split("?")[0] === `${baseUrl}/_/api/plugin-host`) seen.catalogs++;
  });
  return seen;
}

await runCase("plugin-styles-native", async f => {
  const { headers } = await nativeFixtureAdmin(f.server);
  const directory = `${instancePlugins(f.state)}/${id}`;
  await Deno.mkdir(directory, { recursive: true });
  await Deno.writeTextFile(`${directory}/styles.css`, css("3px"));
  await Deno.writeTextFile(`${directory}/app.js`, "export function activate() {}");
  await Deno.writeTextFile(`${directory}/manifest.json`, JSON.stringify({ id, name: "Probe styles", runtime: { client: "app.js" } }));
  const catalog = async () => (await f.api("plugin-host", "GET", undefined, headers)).body;
  await waitUntil(async () => (await catalog()).plugins.some(plugin => plugin.id === id) ? done() : pending(), { label: "the plugin is listed", intervalMs: 100 });

  for (const name of builtIn) {
    const { policy: { revision, signature } } = await catalog();
    const { status, body } = await f.api(`plugin-host/${name}/enabled`, "PUT", { enabled: false, revision, signature }, headers);
    assertEquals(status, 200, JSON.stringify(body));
  }

  const reader = await nativeSession({ port: Number(Deno.env.get("CDP_PORT") ?? 9335) });
  try {
    const [{ login, password }] = nativeAccountScenario().identity.people;
    await signInNative(f.session, f.server, { login, password }, { returnPath: "/readme" });
    await reader.goto(f.baseUrl + "/readme");
    const pages = [f.session, reader];
    async function bothShow(expected) {
      for (const page of pages) await page.poll(`${outline} === ${JSON.stringify(expected)}`);
    }
    async function toggle() {
      await withNativeMutationReceipt(f.session, { method: "PUT", url: `${f.baseUrl}/_/api/plugin-host/${id}/enabled?vault=globnotes` },
        () => f.page.click(pluginSwitch));
    }
    await openNativeSettings(f.session, "core:plugins");
    const on = await f.session.read(pluginSwitch, `document.querySelector(${JSON.stringify(pluginSwitch)}).getAttribute("aria-checked") === "true"`);
    await bothShow(on ? "3px" : "none");
    if (on) { await toggle(); await bothShow("none"); }
    for (const page of pages) await page.evaluate("window.__sameDocument = true");
    const seen = pages.map(page => observeRequests(page, f.baseUrl));

    await toggle();
    await bothShow("3px");
    await toggle();
    await bothShow("none");
    await toggle();
    await bothShow("3px");
    assertEquals(seen.map(page => page.styles.length), [3, 3]);

    // An unrelated change: both pages read the catalog again and load no styles.
    const { policy } = await catalog();
    const before = seen.map(page => page.catalogs);
    const { status, body } = await f.api("plugin-host/policy", "PUT",
      { revision: policy.revision, signature: policy.signature, autoEnable: !policy.effectiveAutoEnable }, headers);
    assertEquals(status, 200, JSON.stringify(body));
    await waitUntil(() => seen.every((page, index) => page.catalogs > before[index]) ? done() : pending(seen), { label: "both pages read the catalog again" });
    await bothShow("3px");
    assertEquals(seen.map(page => page.styles.length), [3, 3]);

    // An update: the same plugin with other code.
    await Deno.writeTextFile(`${directory}/styles.css`, `@import url("${missing}");\n` + css("7px"));
    await catalog();
    await bothShow("7px");
    assertEquals(seen.map(page => [page.styles.length, page.imports]), [[4, 1], [4, 1]]);

    const facts = await Promise.all(pages.map(page => page.evaluate(`({ same: window.__sameDocument, secure: isSecureContext, origin: location.origin,
      links: document.querySelectorAll("link[href*='plugins.css']").length })`)));
    assertEquals(facts, pages.map(() => ({ same: true, secure: false, origin: f.baseUrl, links: 1 })));
    assertEquals(reader.errors, []);
    return { requests: seen, secure: facts[0].secure, origin: facts[0].origin };
  } finally { await reader.close(); }
});
