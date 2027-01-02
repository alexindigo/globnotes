// SPDX-License-Identifier: LGPL-3.0-only
// Settings -> Plugins with plugins from sources. Here: turning on and updating
// to versions that are on the server already. Browse, Check for updates and
// Install are in plugin-browse-scenarios.mjs.
import { assert, assertEquals } from "@std/assert";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { fixtureScope } from "./fixture-ownership.mjs";
import { captureNativeDiagnostics } from "./harness-helpers.mjs";
import { finalizeNativeCase, runWithNativeDiagnostics } from "./native-case-finalization.mjs";
import { parseFixtureArguments } from "./native-fixture-cases.mjs";
import { browseLayout, duringDownload, install, meanwhile, repair, update } from "./plugin-browse-scenarios.mjs";
import { CARDS, DRAW, DRAWING, FONTS, GEO, JOURNAL, LIBRARIES, LONG, MARK, METEO, accessible, again, alex, boot, browser, cardsAt, confirm, dialog, dialogGone, fits, focused, gone, interrupt, later, long, note, offer, openReview, openVault, pageGroups, pictures, placed, plugin, prepare, press, reviewShown, row, said, sam, secondAdmin, settle, stepNotice, tabTo, text, tick, toggle, top, turnOnButton } from "./plugin-sources-fixture.mjs";
import { openNativeSettings } from "./settings-access-native.mjs";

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
  const { scope, git, admin, result } = f, session = await browser(f, alex);
  const policy = async vault => { const { effectiveAutoUpdate, autoUpdateSource } = (await admin.catalog(vault)).policy; return [effectiveAutoUpdate, autoUpdateSource]; };
  const control = '[data-plugin-policy="auto-update"] [role="switch"]', origin = id => text(`${row(id)} .plugin-row-origin`);
  const shows = on => session.poll(`document.querySelector(${JSON.stringify(control)})?.getAttribute("aria-checked") === "${on}"`);
  /** A newer version that may do nothing new, brought by the other vault. */
  const bring = async version => { await f.push([cardsAt(version), long], "homelab"); await admin.store("work", "homelab", CARDS); };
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
  await session.send("Emulation.setLocaleOverride", { locale: "en-US" });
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

// --- Layout ------------------------------------------------------------------------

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

const VARIANTS = { "turn-on": [turnOn], "two-admins": [twoAdmins], "lost-reply": [lostReply], "auto-update": [autoUpdate], "last-check": [lastCheck], layout: [layout],
  install: [install], update: [update], meanwhile: [meanwhile], "during-download": [duringDownload], repair: [repair, artifacts => ({ restarts: artifacts })],
  // A folder that the operator placed, for one of the rows.
  "browse-layout": [browseLayout, () => ({ folders: { "house-rules/manifest.json": JSON.stringify({ id: "house-rules", name: "House rules", version: "1.0.0", license: "MIT" }), "house-rules/client.js": "export default () => [];\n" } })] };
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
        const [scenario, options] = VARIANTS[name], sessions = [], fixture = { scope, sessions, artifacts, result, ...await prepare(scope, options?.(artifacts)) };
        await runWithNativeDiagnostics(async () => {
          const session = await scenario(fixture);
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
