// SPDX-License-Identifier: LGPL-3.0-only
// A render plugin that misses its start limit: what Settings says while the
// server tries again, and the open note once the plugin runs, without a reload.
import { instancePlugins, nativeAccountScenario } from "./config-fixture.mjs";
import { nativeFixtureAdmin } from "./harness-helpers.mjs";
import { runCase } from "./legacy-fixture.mjs";
import { openNativeSettings, signInNative } from "./settings-access-native.mjs";
import { assert } from "./test-outcomes.mjs";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";

const id = "slow-start", gate = "slow-start-go.txt";
const attention = `[data-plugin-inventory-id="${id}"] .plugin-row-attention`;
const text = "Failed: it did not start in time. Trying again.";
// Its first sync ends only when the test adds a file to the vault.
const code = `
export const getSelectors = () => [{ node: "fence", language: "slow" }];
export const parseNode = () => ({ parts: ["<b data-slow-start>slow plugin output</b>"] });
export async function onSync(ctx) {
  for (;;) {
    try { await ctx.readFile(${JSON.stringify(gate)}); return; }
    catch { await new Promise(resolve => setTimeout(resolve, 100)); }
  }
}
`;

await runCase("plugin-start-retry-native", async f => {
  const { headers } = await nativeFixtureAdmin(f.server);
  const directory = `${instancePlugins(f.state)}/${id}`;
  await Deno.mkdir(directory, { recursive: true });
  await Deno.writeTextFile(`${directory}/manifest.json`, JSON.stringify({ id, name: "Slow start" }));
  await Deno.writeTextFile(`${directory}/main.js`, code);
  await Deno.writeTextFile(`${f.vault}/slow.md`, "# Slow\n\n```slow\nplain\n```\n");
  const row = async () => (await f.api("plugin-host", "GET", undefined, headers)).body.plugins.find(plugin => plugin.id === id);
  const reach = (label, matches) => waitUntil(async () => {
    const plugin = await row();
    return plugin && matches(plugin) ? done(plugin) : pending({ status: plugin?.status, failure: plugin?.failure });
  }, { label, intervalMs: 100 });

  const [{ login, password }] = nativeAccountScenario().identity.people;
  await signInNative(f.session, f.server, { login, password }, { returnPath: "/slow" });
  await reach("the missed start", plugin => plugin.failure?.retry === "scheduled");
  await f.page.poll("document.querySelector('.toast-viewer pre code')?.textContent.includes('plain')");
  await f.page.evaluate("window.__openNote = document.querySelector('.toast-viewer'); true");
  await openNativeSettings(f.page, "core:plugins");
  await f.page.poll(`document.querySelector(${JSON.stringify(attention)})?.textContent.trim()===${JSON.stringify(text)}`);
  await f.page.evaluate(`document.querySelector(${JSON.stringify(attention)}).scrollIntoView({ block: "center" }); true`);
  await f.page.screenshot(`${f.directory}/settings.png`);

  await reach("a later attempt", plugin => plugin.status === "starting");
  await Deno.writeTextFile(`${f.vault}/${gate}`, "go");
  const running = await reach("the plugin running", plugin => plugin.status === "ready");
  assert(!running.failure, "A running plugin still reports its earlier failure");
  await f.page.poll(`!!document.querySelector('[data-plugin-inventory-id="${id}"]') && !document.querySelector(${JSON.stringify(attention)})`);
  await f.page.click('[aria-label="Close settings"]');
  await f.page.poll("document.querySelector('.toast-viewer [data-slow-start]')?.textContent==='slow plugin output'");
  assert(await f.page.evaluate("window.__openNote === document.querySelector('.toast-viewer')"), "The note was reloaded instead of rendered again");
  await f.page.screenshot(`${f.directory}/note.png`);
  return { settings: text, renderedWithoutReload: true, secure: await f.page.evaluate("isSecureContext"), origin: await f.page.evaluate("location.origin") };
});
