// SPDX-License-Identifier: LGPL-3.0-only
// Browse, Check for updates and Install, for plugin-sources-native.mjs.
import { assertEquals } from "@std/assert";
import { directoryTreeFiles } from "../../../tests/helpers/directory_names.ts";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { openNativeSettings } from "./settings-access-native.mjs";
import { BOOK, CARDS, DRAW, DRAWING, DRAW_NEW, FONTS, LIBRARIES, LONG, MARK, READWISE, accessible, again, alex, book, browser, builtIn, cards, confirm, dialog, dialogGone, drawings, gone, interrupt, journal, kanban, later, long, note, offer, openReview, openVault, pageGroups, pictures, placed, plugin, press, repository, reviewShown, row, said, sam, secondAdmin, service, tabTo, text, tick, toggle, top } from "./plugin-sources-fixture.mjs";

const at = id => `[data-plugin-browse-id="${id}"]`, act = id => `${at(id)} button`;
const browseButton = '[data-plugin-sources] button[aria-label="Browse plugins"]', checkButton = "[data-plugin-sources] button", backButton = "[data-plugin-browse] .settings-page-heading button";
const browseSaid = (session, id, expected) => session.poll(`${text(`${at(id)} [data-plugin-step-notice]`)} === ${JSON.stringify(expected)}`);
const checkSaid = (session, ...expected) => session.poll(`JSON.stringify([...document.querySelectorAll("[data-plugin-sources] > p")].map(line => line.textContent)) === ${JSON.stringify(JSON.stringify(expected))}`);
/** Each section: its name, its state, and each row with its last text and its button. */
const sections = session => session.evaluate(`[...document.querySelectorAll("[data-plugin-source]")].map(one => [one.querySelector("h3").textContent, one.querySelector("[role=status]").textContent, one.querySelector("[role=alert]")?.textContent ?? "",
  ...[...one.querySelectorAll("article")].map(row => [row.querySelector("h4").textContent, row.querySelector(":scope > span")?.textContent ?? row.querySelector(".browse-copy > p:nth-of-type(3)")?.textContent ?? "", row.querySelector(":scope > button")?.textContent.trim() ?? ""])])`);
const listed = session => session.poll(`document.querySelectorAll("[data-plugin-source]").length === 2 && ![...document.querySelectorAll("[data-plugin-source] [role=status]")].some(one => one.textContent.startsWith("Looking"))`);
async function openBrowse(session) { await session.click(browseButton); await listed(session); }
async function check(session) { await session.click(checkButton); await session.poll(`document.querySelector("[data-plugin-sources] [role=status]").textContent !== "Looking for updates..." && !!document.querySelector("[data-plugin-sources] .source-result")`); }
/** The steps this page sent, by name. */
function steps(session) {
  const sent = [];
  session.page.onEvent(({ method, params }) => { const name = method === "Network.requestWillBeSent" && params.request.method === "POST" && /\/plugin-sources\/(\w+)\?/.exec(params.request.url)?.[1]; if (name) sent.push(name); });
  return sent;
}
const state = async (admin, vault, id) => { const { enabled, source } = await admin.find(vault, id); return [enabled, source.version, source.code]; };
/** The sources contacted since `from`, by name: they are read at the same time, in no order. */
const contacted = (git, from) => [...new Set(git.requests.slice(from).map(request => /\/(\w+)\.git/.exec(request)[1]))].sort();

// --- Install, turn on, and what other pages and vaults see -------------------

export async function install(f) {
  const { git, admin, server, result } = f;
  await f.push([book(), journal, DRAW_NEW, kanban]); await secondAdmin(f);
  const session = await browser(f, alex), before = git.requests.length;
  await tabTo(session, browseButton, { from: toggle(CARDS), back: true }); await press(session, "Enter"); await listed(session);
  assertEquals([await session.evaluate("document.activeElement.textContent"), contacted(git, before)], ["Browse plugins", ["homelab", "official"]]);
  const official = ["Official", "", "", ["Book highlights", "", "Install"], ["Daily journal", "Installed", ""], ["Excalidraw drawings", "This vault uses 1.2.0.", "Review update"],
    ["Kanban boards", "Needs globnotes 99.0.0 or later. This server runs 3.1.3.", ""]];
  assertEquals(await sections(session), [official, ["Homelab", "", "", ["Recipe cards", "Installed", ""], ["Household recipe collection", "", "Install"]]]);

  assertEquals(await accessible(session, act(BOOK)), ["button", "Install Book highlights", ""]);
  await tabTo(session, act(BOOK)); await press(session, "Enter"); await reviewShown(session, "Install plugin"); await press(session, "Escape"); await dialogGone(session);
  await session.poll(`document.activeElement === document.querySelector(${JSON.stringify(act(BOOK))})`);
  await press(session, "Enter"); await reviewShown(session, "Install plugin");
  assertEquals(await dialog(session), [["What it can do", ["Read files in the Highlights folder", null], ["Create, change and delete files in the Highlights folder", null], ["See the names and times of changed files", null],
    [`Connect to ${READWISE}`, null], ["Run in the browser", null], ["Change how globnotes looks", null], ["Run on the server", null]]]);
  await tabTo(session, confirm); await press(session, "Enter");
  await browseSaid(session, BOOK, "Version 2.0.1 is installed. Turn it on in Plugins to use it in this vault."); await dialogGone(session);
  await session.poll(`document.activeElement === document.querySelector(${JSON.stringify(`${at(BOOK)} h4`)})`);
  const installed = git.requests.length; official[3] = ["Book highlights", "Installed", ""]; assertEquals((await sections(session))[0], official);
  result.outcomes.push("keyboard only: Browse lists both sources, Install opens its review, and afterwards the row says Installed");

  // Another Admin installs something else: this page follows.
  const second = await browser(f, sam); await openBrowse(second); await openReview(second, act(LONG), "Install plugin"); await second.click(confirm);
  await browseSaid(second, LONG, "Version 1.0.0 is installed. Turn it on in Plugins to use it in this vault."); const other = git.requests.length;
  await session.poll(`${text(`${at(LONG)} > span`)} === "Installed"`); assertEquals([git.requests.length, other > installed], [other, true]);
  result.outcomes.push("an install of another Admin changes the row here, without a request to the source");

  await tabTo(session, backButton, { back: true }); await press(session, "Enter"); await session.poll(`document.activeElement === document.querySelector(${JSON.stringify(browseButton)})`);
  assertEquals(await session.evaluate(`[document.querySelectorAll(".plugin-step-notice-shown").length, ${text(`${row(BOOK)} .plugin-row-offer`)}]`), [0, "Installed, but not used in this vault yet."]);
  const turnOn = `${row(BOOK)} .plugin-row-toggle-lane button`; await openReview(session, turnOn, "Turn on plugin"); await session.click(tick(READWISE)); await session.click(confirm); await said(session, BOOK, "The plugin is on.");
  const written = vault => Deno.readTextFile(`${server.root}/${vault}/Highlights/Dune.md`).catch(() => null);
  await waitUntil(async () => await written("family") ? done() : pending(), { label: "the plugin wrote its note" });
  assertEquals([await written("family"), await written("work"), (await admin.catalog("work")).plugins.some(({ id }) => id === BOOK), await admin.reach("family", BOOK), git.requests.length], ["Fear is the mind-killer.\n", null, false, [READWISE], other]);
  await session.goto(`${server.baseUrl}/family/Highlights/Dune`); await session.poll(`${text(".toast-viewer")}?.includes("mind-killer")`);
  result.outcomes.push("turned on, the plugin writes a note that the page shows; the other vault does not have it");

  // What was said ends with Settings, and Browse does not come back by itself.
  await openNativeSettings(session, "core:plugins"); await openBrowse(session); await openReview(session, act(DRAW), "Review update"); await session.button("Keep 1.2.0", top); await dialogGone(session);
  const reads = git.requests.length; await session.click('[aria-label="Close settings"]'); await session.poll(gone("#settings-modal-title")); await openNativeSettings(session, "core:plugins");
  assertEquals([await session.evaluate(`[${gone("[data-plugin-browse]")}, document.querySelectorAll(".plugin-step-notice-shown").length]`), git.requests.length], [[true, 0], reads]);
  return session;
}

// --- Updates from the source ---------------------------------------------------

export async function update(f) {
  const { server, git, admin, result } = f, session = await browser(f, alex);
  const newest = (await admin.catalog("work")).notAccepted.find(({ id }) => id === DRAW); await admin.accept("work", DRAW, newest.fingerprint);
  await f.push([journal, drawings("1.4.0", [LIBRARIES, DRAWING])]);
  await session.poll(`${text(`${row(DRAW)} .plugin-row-offer > span`)}?.startsWith("Version 1.3.0 is available.")`);
  await check(session); await checkSaid(session, "1 update found.");
  await session.poll(`${text(`${row(DRAW)} .plugin-row-offer > span`)} === "Version 1.4.0 is available. This vault keeps 1.2.0 until you accept the update."`);
  await openReview(session, offer(DRAW), "Review update");
  const ticks = host => session.evaluate(`document.querySelector(${JSON.stringify(tick(host))})?.checked ?? null`);
  assertEquals([await ticks(DRAWING), await ticks(LIBRARIES), await ticks(FONTS)], [false, true, null]);
  await session.click(tick(DRAWING)); await session.click(tick(LIBRARIES)); await session.click(confirm); await said(session, DRAW, "This vault uses 1.4.0 now."); await checkSaid(session, "No updates found.");
  assertEquals([await state(admin, "family", DRAW), await admin.reach("family", DRAW), await state(admin, "work", DRAW)], [[true, "1.4.0", "ready"], [DRAWING], [true, "1.3.0", "ready"]]);
  const before = git.requests.length; await openVault(session, server, "work");
  await session.poll(`${text(`${row(DRAW)} .plugin-row-offer`)} === "Version 1.4.0 is available. This vault keeps 1.3.0 until you accept the update.Review update"`); assertEquals(git.requests.length, before);
  result.outcomes.push("updated from the source with exactly the ticked address; the other vault keeps its version and shows Review update");

  await session.click(toggle(DRAW)); await session.poll(`document.querySelector(${JSON.stringify(toggle(DRAW))})?.getAttribute("aria-checked") === "false"`);
  await f.push([journal, drawings("1.5.0", [LIBRARIES, DRAWING])]); await check(session); await openReview(session, offer(DRAW), "Review update");
  assertEquals(await session.evaluate(`[document.querySelectorAll('${top} input').length, [...document.querySelectorAll('${top} .settings-actions button')].map(one => one.textContent.trim())]`), [0, ["Keep 1.3.0", "Install"]]);
  await session.click(confirm); await said(session, DRAW, "Version 1.5.0 is on this server now."); assertEquals(await state(admin, "work", DRAW), [false, "1.3.0", "ready"]);
  const stored = git.requests.length; await openReview(session, offer(DRAW), "Review update"); await session.click(confirm); await said(session, DRAW, "This vault uses 1.5.0 now.");
  assertEquals([await state(admin, "work", DRAW), git.requests.length], [[true, "1.5.0", "ready"], stored]);
  result.outcomes.push("an update of a plugin that is off is only stored; its next review turns it on with the new version, without the source");
  return session;
}

// --- When something changes meanwhile --------------------------------------------

export async function meanwhile(f) {
  const { server, git, admin, result } = f, session = await browser(f, alex), sent = steps(session);
  await f.push([book(), journal, DRAW_NEW]); await f.setReachable("homelab", false); await openBrowse(session);
  assertEquals((await sections(session))[1], ["Homelab", "", "Homelab can't be reached right now."]);
  await f.setReachable("homelab", true); let from = git.requests.length; await session.click('[aria-label="Retry Homelab"]'); await session.poll(`!!document.querySelector(${JSON.stringify(at(CARDS))})`);
  assertEquals([contacted(git, from), (await sections(session)).map(one => one.length)], [["homelab"], [6, 5]]);
  result.outcomes.push("one source fails and the other is listed; Retry reads only the one that failed");

  // Someone else read a newer list: this one is out of date.
  await f.push([book("2.1.0"), journal, DRAW_NEW]); await admin.call("plugin-sources/browse", "work", { source: "official" }); sent.length = 0;
  await session.click(act(BOOK)); await browseSaid(session, BOOK, "The list from Official was out of date and has been read again."); await listed(session);
  assertEquals([sent, await session.evaluate(`[${gone(confirm)}, ${text(`${at(BOOK)} .browse-muted`)}]`), (await admin.catalog("family")).notAccepted.some(({ id }) => id === BOOK)], [["review", "browse"], [true, "Version 2.1.0 by Tomas Vance"], false]);
  result.outcomes.push("a list that is out of date is read again once, and nothing is installed");

  // Another Admin stores the same version while this one looks at its review.
  await openReview(session, act(BOOK), "Install plugin"); await admin.store("work", "official", BOOK); from = git.requests.length; sent.length = 0;
  await session.click(confirm); await reviewShown(session, "Turn on plugin"); await session.poll(`${text(note)} === ${JSON.stringify(`The versions of this plugin were changed meanwhile. ${again}`)}`);
  await session.click(confirm); await browseSaid(session, BOOK, `The plugin is on. Still blocked: ${READWISE}. Open this plugin's row to allow it.`).catch(() => browseSaid(session, BOOK, "The plugin is on."));
  assertEquals([await state(admin, "family", BOOK), git.requests.length, sent], [[true, "2.1.0", "ready"], from, ["install", "review", "accept"]]);
  result.outcomes.push("another Admin stored the same version first: the stored copy is reviewed and turned on, without a second download");

  // The same in this vault: it uses the version already.
  await f.push([book("2.1.0"), journal, drawings("1.4.0", [LIBRARIES])]); await session.click(backButton); await check(session); await openReview(session, offer(DRAW), "Review update");
  const { fingerprint } = await admin.store("work", "official", DRAW); await admin.accept("family", DRAW, fingerprint, LIBRARIES); from = git.requests.length; sent.length = 0;
  await session.click(confirm); await said(session, DRAW, "This vault already uses 1.4.0."); assertEquals([sent, git.requests.length, await session.evaluate(gone(confirm))], [["install"], from, true]);
  result.outcomes.push("another Admin updated this vault first: \"already uses\", and no loop");

  // Leaving the vault while a source is read.
  await openVault(session, server, "family"); const held = git.hold(git.requests.length); await session.click(browseButton); await held.reached;
  await session.click("[data-settings-vault-scope]"); await session.click('[role="menu"][aria-label="Manage vault settings"] [role="menuitem"]:not([aria-checked="true"], [aria-current])', { text: "workAdmin" });
  await session.poll(`location.pathname.startsWith("/work/") && !!document.querySelector(${JSON.stringify(row(MARK))}) && ${text("[data-settings-vault-scope]")} === "work"`); held.release();
  from = git.requests.length; assertEquals([await session.evaluate(`[${gone("[data-plugin-browse]")}, document.querySelectorAll(".source-result").length]`), await pageGroups(session).then(groups => groups[0][0])], [[true, 0], "Installed from sources"]);
  await openBrowse(session); assertEquals((await sections(session)).map(([name]) => name), ["Official", "Homelab"]);
  result.outcomes.push("changing the vault while a source is read ends the read; the other vault starts at Plugins");
  return session;
}

/** The plugin or its version changes in this vault while the new one is downloaded. */
export async function duringDownload(f) {
  const { git, admin, result } = f, session = await browser(f, alex);
  const changeDuring = async (version, change) => {
    await f.push([journal, drawings(version, [LIBRARIES])]); await check(session); await openReview(session, offer(DRAW), "Review update");
    const held = git.hold(git.requests.length); await session.click(confirm); await held.reached; await session.poll(`${text(confirm)} === "Updating..."`); await change(); held.release();
  };
  const stored = (await admin.catalog("family")).plugins.find(({ id }) => id === DRAW).source.review.fingerprint;
  await changeDuring("1.4.0", () => admin.accept("family", DRAW, stored, LIBRARIES));
  await session.poll(`${text(note)} === ${JSON.stringify(`The versions of this plugin were changed meanwhile. ${again}`)}`); assertEquals(await state(admin, "family", DRAW), [true, "1.3.0", "ready"]);
  assertEquals(await session.evaluate(`[...document.querySelectorAll('${top} .settings-actions button')].map(one => one.textContent.trim())`), ["Keep 1.3.0", "Use 1.4.0"]);
  await session.click(confirm); await said(session, DRAW, "This vault uses 1.4.0 now.");
  await changeDuring("1.5.0", () => admin.setEnabled("family", DRAW, false));
  await session.poll(`${text(note)} === ${JSON.stringify(`The plugin was turned off meanwhile. ${again}`)}`); assertEquals(await state(admin, "family", DRAW), [false, "1.4.0", "ready"]);
  await session.click(confirm); await said(session, DRAW, "This vault uses 1.5.0 now."); assertEquals(await state(admin, "family", DRAW), [true, "1.5.0", "ready"]);
  result.outcomes.push("stored, but not turned on: another version or the switch changed during the download; asked again, then accepted");

  // The reply of an install is lost, after the server finished and before it.
  await f.push([book(), journal, drawings("1.5.0", [LIBRARIES])]); await openBrowse(session);
  for (const before of [true, false]) {
    await openReview(session, act(BOOK), "Install plugin"); const wire = await interrupt(session, "plugin-sources/install", { before }); await session.click(confirm); await wire.reached(1);
    await browseSaid(session, BOOK, before ? `This page can't confirm that version 2.0.1 was saved. ${later}` : "Version 2.0.1 is installed. Turn it on in Plugins to use it in this vault."); await wire.close();
  }
  result.outcomes.push("the reply of an install is lost: checked by itself, before and after the server finished");
  return session;
}

// --- Broken copies, and a server that starts again ---------------------------------

export async function repair(f) {
  const { server, git, admin, result } = f, session = await browser(f, alex), sent = steps(session);
  await f.push([journal, drawings("1.4.0", [LIBRARIES, DRAWING])]); await check(session); await checkSaid(session, "1 update found.");
  const from = git.requests.length, text14 = "Version 1.4.0 is available. This vault keeps 1.2.0 until you accept the update.", offered = `${text(`${row(DRAW)} .plugin-row-offer > span`)} === ${JSON.stringify(text14)}`;
  // The page signs in again by itself; what the source listed is still there.
  await server.restart(); await session.poll(`${text("[data-plugin-sources] [role=status]")} === "1 update found." && ${offered}`); assertEquals(git.requests.length, from); sent.length = 0;
  await session.click(offer(DRAW)); await said(session, DRAW, "The list from Official was out of date and has been read again."); await waitUntil(() => git.requests.length > from ? done() : pending(), { label: "the source is read again" }); await session.poll(offered);
  assertEquals([sent, contacted(git, from), await state(admin, "family", DRAW), await session.evaluate(gone(confirm))], [["review", "browse"], ["official"], [true, "1.2.0", "ready"], true]);
  result.outcomes.push("after a server restart a list is out of date: read again once, nothing installed");

  server.breakBeforeStart(async () => {
    const file = `${server.versions}/plugin-versions.json`, record = JSON.parse(await Deno.readTextFile(file)), { folder } = record.plugins.find(({ id }) => id === CARDS).versions[0];
    await Deno.writeTextFile(file, JSON.stringify({ ...record, plugins: record.plugins.filter(({ id }) => id !== DRAW) }));
    await Deno.writeTextFile(directoryTreeFiles(`${server.versions}/.plugin-versions/${folder}`).find(({ name }) => name === "service.js").path, "// damaged\n");
  });
  await server.restart(); await session.poll(`${text(row(DRAW))}?.includes("not stored on this server")`);
  await check(session); await checkSaid(session, "2 updates found.");
  assertEquals(await session.evaluate(`[${text(`${row(DRAW)} .plugin-row-offer > span`)}, ${text(`${row(CARDS)} .plugin-row-offer > span`)}]`), ["Version 1.4.0 can replace it.", "Version 2.0.1 can replace it."]);
  await openBrowse(session);
  for (const [id, version, about] of [[DRAW, "1.4.0", "The version this vault used is missing on this server."], [CARDS, "2.0.1", "The copy of 2.0.1 on this server is damaged. This installs it again."]]) {
    await openReview(session, act(id), "Review update"); assertEquals(await session.evaluate(`[${text(`${top} .review-about > p:last-child`)}, ${text(`${top} .settings-actions button`)}]`), [about, "Cancel"]);
    await session.click(confirm); await browseSaid(session, id, `This vault uses ${version} now.`); assertEquals(await state(admin, "family", id), [true, version, "ready"]);
    await session.poll(`${text(`${at(id)} > span`)} === "Installed" && ${gone(act(id))}`);
  }
  await session.click(backButton); await session.poll(`!!document.querySelector(${JSON.stringify(row(DRAW))})`);
  assertEquals(await session.evaluate(`document.querySelectorAll(".plugin-row-offer button:not([aria-label^='Turn on'])").length`), 0);
  result.outcomes.push("a missing and a damaged version are installed again from Browse; afterwards neither page offers them");
  return session;
}

// --- Pictures ------------------------------------------------------------------------

export async function browseLayout(f) {
  const { git, result } = f, session = await browser(f, alex);
  await f.push([book(), journal, drawings("1.4.0", [LIBRARIES, DRAWING], { hooks: ["pre-rename", "pre-delete"] }), kanban]); await f.setReachable("homelab", false);
  await openBrowse(session); await pictures(session, "browse-source-failed", f);
  await openReview(session, act(BOOK), "Install plugin"); await pictures(session, "install", f);
  await session.click(confirm); await browseSaid(session, BOOK, "Version 2.0.1 is installed. Turn it on in Plugins to use it in this vault."); await pictures(session, "browse-installed", f);
  await session.click(backButton); await check(session); await pictures(session, "after-check", f);
  await openReview(session, offer(DRAW), "Review update"); await pictures(session, "update-from-source", f); await session.button("Keep 1.2.0", top); await dialogGone(session);
  await f.setReachable("homelab", true); await f.push([], "homelab"); await f.push([book(), journal, drawings("1.4.0", [LIBRARIES]), kanban, builtIn, placed, cards, long]);
  await openBrowse(session);
  assertEquals((await sections(session)).map(([name, status, , ...rows]) => [name, status, ...rows.map(([, said, button]) => button || said)]), [["Official", "", "Installed", "Installed", "Review update", "Needs globnotes 99.0.0 or later. This server runs 3.1.3.", "Comes with globnotes.",
    "A folder on the server replaces this plugin.", "Already installed from another source.", "Install"], ["Homelab", "Homelab has no plugins yet."]]);
  await pictures(session, "browse", f);
  const held = git.hold(git.requests.length); await session.click(backButton); await session.click(browseButton); await held.reached; await pictures(session, "browse-reading", f); held.release(); await listed(session);
  result.outcomes.push("every new state at 1280 and 360 px, light and dark: nothing cut, outside or scrolling sideways");
  return session;
}
