// VM-only production consumers for the seven browser/Settings repair groups.
// Transport and plugin-owned module barriers order real application work; they
// never replace a controller, a response, the registry or its ownership logic.
import { nativeSession } from "./native-cdp-session.mjs";
import { bindAddress, httpOrigin } from "./http-origin.mjs";
import { nativeFixtureAdmin, bootServer, captureNativeDiagnostics } from "./harness-helpers.mjs";
import { REVIEW_REPAIR_CASES, parseReviewRepairArguments } from "./review-repair-cases.mjs";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { instancePlugins, nativeAccountScenario, nativeFixtureInput } from "./config-fixture.mjs";
import { settleSettingsInventory } from "./settings-inventory-native.mjs";
import { commitNativeAccess, signInNative, openNativeSettings, selectAccessLevel, tokenExpression } from "./settings-access-native.mjs";
import { fixtureScope } from "../../../tests/helpers/fixture_scope.ts";
import { createFixtureScope } from "../../../tests/helpers/fixture_scope_engine.ts";
import { prepareRepairFixture, repairRequestHandler } from "./repair-fixture-lifetime.mjs";

await fixtureScope(async suite => {
const options = parseReviewRepairArguments(Deno.args);
if (options.help) { console.log("Usage: plugin-review-repairs.mjs --artifacts <directory> [--variant <fixture>]"); Deno.exit(0); }
const selectedCases = REVIEW_REPAIR_CASES.filter(item => !options.variant || item.label === options.variant);
const selected = label => selectedCases.some(item => item.label === label);
if (!options.artifacts) throw Error("--artifacts is required");
const artifacts = options.artifacts;
await Deno.mkdir(artifacts, { mode: 0o700 });
const assert = (value, detail) => { if (!value) throw Error(detail); };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const outcomes = [], fixtures = [];
const password = "review-fixture-current-password", username = "review-fixture";
const cdpPort = Number(Deno.env.get("CDP_PORT"));
assert(Number.isSafeInteger(cdpPort) && cdpPort > 0, "Verified owned CDP_PORT required");
let current, failureReportStarted = false;

function until(predicate, detail) {
  return waitUntil(async () => await predicate() ? done() : pending({ condition: String(predicate) }), { label: detail, intervalMs: 30 });
}
async function sessionAt(base) {
  const session = (await current.scope.acquire(() => nativeSession({ port: cdpPort }), session => session.close())).value; current.sessions.push(session);
  await session.goto(`${base}/Seed`);
  await signInNative(session, { baseUrl: base }, { login: username, password }, { returnPath: "/Seed" });
  await session.poll("!!document.querySelector('.toast-viewer')");
  return session;
}
async function fill(session, selector, value) {
  // Admit native input only after rendered hit-testing is ready, as in the
  // existing production-native input adapters. Never bypass an overlay.
  await session.evaluate("document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))");
  await session.poll(`(()=>{const input=document.querySelector(${JSON.stringify(selector)});if(!input||input.disabled||input.closest('[inert]'))return false;input.scrollIntoView({block:'center',inline:'center'});const r=input.getBoundingClientRect();return r.width>0&&document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===input;})()`);
  await session.click(selector);
  await session.poll(`document.activeElement===document.querySelector(${JSON.stringify(selector)}) && !document.activeElement.disabled && !document.activeElement.closest('[inert]')`);
  await session.key("a", { modifiers: 2, code: "KeyA", windowsVirtualKeyCode: 65 });
  if (value) await session.type(value);
  else await session.key("Backspace", { code: "Backspace", windowsVirtualKeyCode: 8 });
  await session.poll(`document.querySelector(${JSON.stringify(selector)})?.value===${JSON.stringify(value)}`);
}
async function settings(session, page = "core:plugins") {
  if (!await session.evaluate("!!document.querySelector('[aria-label=Settings]')?.getBoundingClientRect().width")) await session.click('[title="Open sidebar"]');
  await session.click('[aria-label="Settings"]');
  await session.click(`[data-settings-nav-id="${page}"]`);
  await session.poll("!!document.querySelector('#settings-modal-title')");
}
const access = session => openNativeSettings(session, "core:access");
async function closeSettings(session) { await session.click('[aria-label="Close settings"]'); await session.poll("!document.querySelector('#settings-modal-title')"); }
async function api(path, method = "GET", body, session) {
  const token = session ? await session.evaluate(tokenExpression()) : current.admin.token;
  const response = await fetch(`${current.server.baseUrl}/_/api/${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
  const text = await response.text(); return { status: response.status, body: text ? JSON.parse(text) : null };
}
const catalog = async session => { const result = await api("plugin-host", "GET", undefined, session); assert(result.status === 200, "Actual catalogue read rejected"); return result.body; };
// The prompt's decision is sent, but no reply arrives. Logging out then says why
// it can't happen, and goes on once the server has answered a check.
async function logoutWithUnknownPermission(session) {
  const top = '[data-modal-top=true]', heading = `document.querySelector('${top} h2')?.textContent`, lost = [];
  const signedIn = () => session.evaluate(tokenExpression());
  const stop = session.page.onEvent(({ method, params }) => {
    if (method !== "Fetch.requestPaused") return;
    lost.push(params.request.method);
    void session.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "ConnectionClosed" });
  });
  async function refusedLogout() {
    await session.button("Log out", "[data-settings-content]");
    await session.poll(`${heading}==="You can't be logged out yet"`);
    const shown = await session.evaluate(`({text:document.querySelector('${top}').textContent,buttons:[...document.querySelectorAll('${top} button')].map(button=>button.textContent.trim())})`);
    assert(shown.text.includes("whether your change to Permissions for Review fixture was saved") && JSON.stringify(shown.buttons) === JSON.stringify(["Log out anyway", "Stay here", "Check again"]), `Logout notice: ${JSON.stringify(shown)}`);
  }
  try {
    await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/_/api/plugin-host/review/permission*", requestStage: "Response" }] });
    await session.button("Approve", top);
    await until(() => lost.length >= 2, "The decision and its read-back were sent and their replies lost");
    // The server stored the decision, so its change event may close the prompt first.
    await session.poll(`(()=>{if(!document.querySelector('#permission-request-title'))return true;
      [...document.querySelectorAll('${top} button')].find(button=>button.textContent.trim()==='Review later'&&!button.disabled)?.click();return false})()`);
    await openNativeSettings(session, "core:account");
    await refusedLogout();
    const before = lost.length;
    await session.button("Check again", top);
    await until(() => lost.length > before, "The check was sent and its reply lost");
    await session.poll(`[...document.querySelectorAll('${top} button')].some(button=>button.textContent.trim()==='Check again'&&!button.disabled)`);
    await session.button("Stay here", top);
    assert(await signedIn(), "A refused logout ended the session");
    await capture("logout-refused-settings");
  } finally { stop(); await session.send("Fetch.disable"); }
  await refusedLogout();
  await capture("logout-notice");
  await session.button("Check again", top);
  await session.poll(`${heading}==="Unsaved changes" && document.querySelector('${top}').textContent.includes("before logout")`);
  await session.button("Discard", top);
  await session.poll("!!document.querySelector('#identity-login-name')");
  assert(!await signedIn(), "The logout that was asked for did not finish");
  return { lostRequests: lost, refusedWhileUnknown: true, finishedAfterCheck: true };
}
async function finishPeerPolicy(expected, unavailable) {
  const peer = current.peer;
  await settleSettingsInventory(peer, expected);
  await peer.poll(`(${expected}) && (${unavailable})===false`);
}
const enabledSwitch = '[data-plugin-inventory-id="review"] .plugin-row-toggle-lane [role=switch]';
async function togglePeer(enabled) {
  const peer = current.peer;
  if (!await peer.evaluate("!!document.querySelector('#settings-modal-title')")) await settings(peer);
  await peer.poll(`document.querySelector('${enabledSwitch}')?.getAttribute('aria-checked')===${JSON.stringify(String(!enabled))} && !document.querySelector('${enabledSwitch}').disabled`);
  await peer.click(enabledSwitch);
  await finishPeerPolicy(`document.querySelector('${enabledSwitch}')?.getAttribute('aria-checked')===${JSON.stringify(String(enabled))}`, `document.querySelector('${enabledSwitch}')?.disabled`);
}
function gateResponse(method, path) {
  current.scope.assertCurrent();
  assert(!current.nextGate, "Overlapping fixture transport admission");
  const gate = { method, path, response: null, released: false, ready: Promise.withResolvers(), release: Promise.withResolvers() };
  current.nextGate = gate; current.gates.push(gate); return gate;
}
/** Hold every such reply, not only the next one, until released. */
function gateResponses(method, path) {
  const gate = gateResponse(method, path);
  current.nextGate = null; current.standingGate = gate; return gate;
}
async function release(gate) {
  if (current.standingGate === gate) current.standingGate = null;
  gate.released = true; gate.release.resolve();
}
async function fixture(label, { protectedAccount = false, browser = false } = {}) {
  assert(fixtures.every(value => value.closed), "Previous successful fixture not closed");
  const lifetime = (await suite.acquire(createFixtureScope, lifetime => lifetime.close())).value;
  let owner;
  return await prepareRepairFixture(lifetime, async scope => {
  const directory = `${artifacts}/${label}`, vault = `${directory}/vault`, state = `${directory}/state/globnotes`, pluginDir = `${instancePlugins(state)}/review`;
   await Deno.mkdir(vault, { recursive: true }); await Deno.mkdir(pluginDir, { recursive: true });
   await Deno.mkdir(state, { recursive: true });
  await Deno.writeTextFile(`${vault}/Seed.md`, "Review seed.\n");
   const scenario = nativeAccountScenario({ account: { login: username, password }, everybody: protectedAccount ? "none" : "edit" });
   if (label === "access-conflict") {
     scenario.identity.people.push({ login: "review-target", password: "review-target-fixture-password" });
     scenario.identity.grants["review-target"] = "view";
   }
   const { fixtureScenario } = await nativeFixtureInput(scenario);
  const descriptor = key => ({ id: "preferences", label: "Repair preferences", renderer: { kind: "declarative-v1", version: 1 }, fields: [{ key, label: key.toUpperCase(), type: "text", default: `${key}-default` }] });
  const manifest = { id: "review", name: "Review fixture", runtime: { server: "service.js", ...(browser ? { client: "browser.js" } : {}) }, capabilities: { network: false, imports: false, read: [], write: [] }, settings: [descriptor("message")] };
  await Deno.writeTextFile(`${pluginDir}/manifest.json`, JSON.stringify(manifest));
  await Deno.writeTextFile(`${pluginDir}/service.js`, `const owner=crypto.randomUUID();export function activate(ctx){ctx.commands.register({id:'inspect',label:'Inspect repair fixture',target:'server'},()=>({owner}));ctx.commands.register({id:'request',label:'Request repair scope',target:'server'},async()=>{const view=await ctx.permissions.status();return ctx.permissions.requestAccess({kind:'network',hosts:['127.0.0.1:9'],reason:'Repair prompt fixture'},{source:view.source});});}`);
  await Deno.writeTextFile(`${state}/plugins.json`, JSON.stringify({ enabled: ["review"], autoEnable: false }));
  current = { label, directory, vault, state, pluginDir, manifest, descriptor, protectedAccount, sessions: [], gates: [], browserHolds: [], requests: [], scope, close: () => lifetime.close(), closed: false };
   owner = current;
  scope.onCancel(() => {
    for (const gate of owner.gates) { gate.released = true; gate.release.resolve(); }
    for (const hold of owner.browserHolds) hold.resolve();
  });
  fixtures.push(current);
  if (browser) await browserCode("seed");
  current.server = (await scope.acquire(() => bootServer(vault, state, { fixtureScenario, logsDir: directory }), server => server.close())).value;
  current.admin = await nativeFixtureAdmin(current.server);
    current.proxy = (await scope.acquire(() => Deno.serve({ hostname: bindAddress(), port: 0, onListen() {} }, repairRequestHandler(scope, async (request, signal) => {
    const url = new URL(request.url);
    if (url.pathname === "/fixture/browser-A") {
      const barrier = Promise.withResolvers(); owner.browserHolds.push(barrier); await barrier.promise;
      return new Response("release old activation");
    }
     const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer();
     scope.assertCurrent();
    const headers = new Headers(request.headers); headers.delete("host"); headers.delete("content-length");
    const response = await fetch(`${owner.server.baseUrl}${url.pathname}${url.search}`, { method: request.method, headers, body, redirect: "manual", signal });
    scope.assertCurrent();
    owner.requests.push({ method: request.method, path: url.pathname, status: response.status, at: Date.now() });
    const gate = [owner.nextGate, owner.standingGate].find(gate => gate?.method === request.method && gate.path === url.pathname);
    if (gate) {
      if (gate === owner.nextGate) owner.nextGate = null;
      const bytes = await response.arrayBuffer(); scope.assertCurrent(); gate.response = { status: response.status, body: new TextDecoder().decode(bytes), at: Date.now() }; gate.ready.resolve();
      await gate.release.promise;
      return new Response(bytes, { status: response.status, headers: response.headers });
    }
    return new Response(response.body, { status: response.status, headers: response.headers });
   })), proxy => proxy.shutdown())).value;
  current.entryBase = httpOrigin(current.proxy.addr.port);
  current.session = await sessionAt(current.entryBase);
  current.peer = await sessionAt(current.server.baseUrl);
  current.peerPolicyWrites = 0;
   current.peer.page.onEvent(event => {
     if (event.method === "Network.requestWillBeSent" && event.params.request.method === "PUT" && /^\/_\/api\/plugin-host\/(?:policy|review\/enabled)$/.test(new URL(event.params.request.url).pathname)) current.peerPolicyWrites++;
   });
  await Deno.writeTextFile(`${directory}/ownership.json`, JSON.stringify({ label, vault, state, serverPid: current.server.pid, baseUrl: current.server.baseUrl, entryBase: current.entryBase,
    contexts: current.sessions.map(session => ({ targetId: session.targetId, browserContextId: session.browserContextId })) }, null, 2), { createNew: true });
  }, error => reportFailure(error, owner));
}
async function browserCode(kind) {
  await Deno.writeTextFile(`${current.pluginDir}/browser.js`, `export async function activate(ctx){
    const kind=${JSON.stringify(kind)}, nonce=ctx.createUuid();
    const marker=document.createElement('output');marker.dataset.reviewOwner=kind;marker.dataset.nonce=nonce;marker.dataset.events='0';marker.dataset.commands='0';marker.hidden=true;document.body.append(marker);ctx.register(()=>marker.remove());
    ctx.commands.register({id:'inspect-browser',label:'Inspect browser repair',target:'browser'},()=>{marker.dataset.commands=String(Number(marker.dataset.commands)+1);return {kind,nonce};});
    ctx.events.on('note:save',()=>{marker.dataset.events=String(Number(marker.dataset.events)+1);});
    if(kind==='A'){
      await fetch('/fixture/browser-A');
      const audit=document.createElement('output');audit.dataset.retiredAudit='A';audit.hidden=true;document.body.append(audit);
      let denied=0;for(const create of [()=>ctx.commands.register({id:'ghost',label:'Ghost retired command'},()=>{}),()=>ctx.events.on('note:save',()=>{audit.dataset.ghostEvent='1';}),()=>ctx.timers.setTimeout(()=>{audit.dataset.ghostTimer='1';},0),()=>ctx.timers.setInterval(()=>{audit.dataset.ghostInterval='1';},10)]){try{create();}catch{denied++;}}audit.dataset.denied=String(denied);
      throw Error('owned old activation failure');
    }
  }`);
}
async function capture(label, owner = current) {
  await captureNativeDiagnostics(owner.session ?? owner.sessions[0], {
    imagePaths: [`${owner.directory}/${label}.png`, ...(label === "failure" ? [`${artifacts}/failure.png`] : [])],
    geometryPath: `${owner.directory}/${label}.json`,
  });
}
function failureDetails(error) {
  return [error?.stack ?? String(error), ...(error instanceof AggregateError ? error.errors.map(failureDetails) : [])].join("\n");
}
async function reportFailure(error, owner) {
  // The create-new report belongs to the suite, even before a fixture exists.
  if (failureReportStarted) return;
  failureReportStarted = true;
  let captureFailure;
  if (owner && !owner.closed && owner.sessions.length) {
    try { await capture("failure", owner); }
    catch (diagnosticError) { captureFailure = failureDetails(diagnosticError); }
  }
  await Deno.writeTextFile(`${artifacts}/failure.json`, JSON.stringify({ failure: failureDetails(error), captureFailure, outcomes, current: owner && { label: owner.label, directory: owner.directory, vault: owner.vault, state: owner.state, serverPid: owner.server?.pid, entryBase: owner.entryBase,
    sessions: owner.sessions.map(session => ({ targetId: session.targetId, browserContextId: session.browserContextId })), requests: owner.requests, serverLogs: owner.server?.logs, unresolvedGates: owner.gates.filter(gate => !gate.released).map(gate => ({ method: gate.method, path: gate.path, response: gate.response })) } }, null, 2), { createNew: true });
  console.error(`Retained native repair failure: ${error?.message ?? String(error)}; ${artifacts}/failure.json`);
}
async function outcome(group, consumers) {
  assert(!outcomes.some(row => row.group === group), "Duplicate repair group");
  outcomes.push({ group, passed: true, fixture: current.label, consumers });
  await Deno.writeTextFile(`${artifacts}/outcomes.json`, JSON.stringify(outcomes, null, 2)); console.log(`ok: ${group}`);
}
async function finish() {
  assert(current.gates.every(gate => gate.released), "Successful fixture has an unresolved transport gate");
  for (const session of current.sessions) assert(!session.errors.length, "Unexpected production page exception");
  await current.close(); current.closed = true;
  await Deno.writeTextFile(`${current.directory}/closure.json`, JSON.stringify({ serverClosed: true, ownedContextsClosed: true, rootsRetained: true, requests: current.requests }, null, 2), { createNew: true });
}

try {
  if (selected("inventory-handoff")) {
  await fixture("inventory-handoff", { protectedAccount: true });
  await settings(current.session);
  const token = await current.session.evaluate("sessionStorage.getItem('globnotes:session:root')"), gate = gateResponse("PUT", "/_/api/plugin-host/review/enabled");
  await current.session.click(enabledSwitch); await until(() => gate.response, "Inventory PUT not reached");
  assert(gate.response.status === 200 && !(await catalog(current.session)).plugins.find(plugin => plugin.id === "review").enabled, "Held inventory PUT did not persist upstream");
  // Every way out waits for the held write and then says why it can't happen.
  async function refused(title) {
    await current.session.poll(`document.querySelector('[data-modal-top=true] h2')?.textContent===${JSON.stringify(title)} && document.querySelector('[data-modal-top=true]').textContent.includes('Your change to Plugins is still being saved or checked.')`);
    await current.session.button("Stay here", '[data-modal-top=true]');
  }
  await current.session.click('[aria-label="Close settings"]'); await refused("Settings can't close yet");
  await current.session.poll("document.querySelector('[data-inventory-recovery]')?.textContent.includes('unknown')");
  await current.session.button("Access", '[aria-label="Settings pages"]'); await refused("This page can't be left yet");
  await current.session.button("Account", '[aria-label="Settings pages"]'); await refused("This page can't be left yet");
  assert(await current.session.evaluate(`!!document.querySelector('[data-plugin-inventory]') && !document.querySelector('#identity-setup-title') && sessionStorage.getItem('globnotes:session:root')===${JSON.stringify(token)}`), "Unresolved policy admitted a page/session handoff");
  await capture("inventory-unknown-retained"); await release(gate);
  await settleSettingsInventory(current.session, `document.querySelector('${enabledSwitch}')?.getAttribute('aria-checked')==='false'`);
  assert(await current.session.evaluate(`!!document.querySelector('[data-plugin-inventory]') && sessionStorage.getItem('globnotes:session:root')===${JSON.stringify(token)}`), "Late ACK resumed an aborted close/page transition");
  const policy = JSON.parse(await Deno.readTextFile(`${current.state}/plugins.json`));
  assert(policy.disabled.includes("review") && current.requests.filter(row => row.method === "PUT" && row.path.endsWith("/enabled")).length === 1, "Inventory policy was replayed or not stored");
  await outcome("inventory handoff", { policy, upstreamStatus: gate.response.status, oneWrite: true, protectedSessionRetained: true, lateHandoffNotResumed: true }); await finish();
  }

  if (selected("access-conflict")) {
  await fixture("access-conflict", { protectedAccount: true });
  await access(current.session);
  const choose = (session, level) => selectAccessLevel(session, "#access-everybody", level);
  const accessView = await api("access", "GET", undefined, current.session);
  const target = accessView.body.named.find(row => row.login === "review-target");
  assert(accessView.status === 200 && target?.level === "view", "Expected an independent named grant to edit");
  const targetField = `#access-${target.id}`;
  await choose(current.session,'edit');
  await selectAccessLevel(current.session, targetField, "edit");
  await access(current.peer);await choose(current.peer,'view');
  // The peer's change refreshes this session. Hold every such refresh, so that
  // it lands while the review below is still being answered.
  const refresh = gateResponses('GET', '/_/api/config');
  await commitNativeAccess(current.peer, `${current.server.baseUrl}/_/api/access`, () => current.peer.button('Save access'));
  const before=await Deno.readTextFile(`${current.state}/access.json`),credentials=await Deno.readTextFile(`${current.directory}/state/_/accounts.json`);
  await current.session.button('Save access');await current.session.poll("document.querySelector('[data-settings-content]')?.textContent.includes('Access was not saved.')");
  assert(await Deno.readTextFile(`${current.state}/access.json`)===before,'Conflicted ACL write preserves current bytes');
  await capture('access-conflict-review');
  await until(() => refresh.response, 'The peer change did not refresh this session');
  const reads = () => current.requests.filter(row => row.method === 'GET' && row.path === '/_/api/access').length;
  const readsBefore = reads(), review = gateResponse('GET', '/_/api/access');
  await current.session.button('Review current access'); await until(() => review.response, 'Review read not reached');
  // Only a session that was replaced reads the note index again.
  const mark = current.requests.length; await release(refresh);
  await until(() => current.requests.slice(mark).some(row => row.path === '/_/api/note-index'), 'The session was not refreshed during the review');
  await release(review);
  await current.session.poll("document.querySelector('[data-settings-content]')?.textContent.includes('Current access reviewed')");
  assert(await current.session.evaluate(`document.querySelector('#access-everybody')?.value===JSON.stringify('view') && document.querySelector(${JSON.stringify(targetField)})?.value===JSON.stringify('edit') && document.querySelector('[data-settings-content]')?.textContent.includes('Updated by someone else: Everybody else.')`), 'Review drops and names the overlapping choice while retaining the independent proposal');
  assert(reads()===readsBefore+2,'The review was asked again once, under the refreshed session');
  assert(current.requests.filter(row=>row.method==='PUT'&&row.path==='/_/api/access').length===1,'Review does not replay writes');
  await commitNativeAccess(current.session, `${current.entryBase}/_/api/access`, () => current.session.button('Save access'));
  const stored=JSON.parse(await Deno.readTextFile(`${current.state}/access.json`));assert(stored.everybody==='view'&&stored.grants[target.id]==='edit'&&stored.revision===3,'Explicit retry commits only the independent edit against the reviewed ACL revision');
  assert(await Deno.readTextFile(`${current.directory}/state/_/accounts.json`)===credentials,'ACL recovery never edits credentials');
  assert((await api('auth-check','GET',undefined,current.session)).status===200,'Own session unaffected by ordinary ACL changes');
  await outcome('Access conflict recovery',{conflictedBytesRetained:true,reviewedRevision:2,reviewSurvivedRefresh:true,finalRevision:stored.revision,retainedProposal:true,peerChoicePreserved:true,separateSaves:2,credentialsUnchanged:true});await finish();
  }

  if (selected("browser-ownership")) {
  await fixture("browser-ownership", { browser: true });
  await current.session.poll("!!document.querySelector('[data-review-owner=seed]')");
  await settings(current.session, "core:keybindings"); await current.session.button("Obsidian"); await closeSettings(current.session);
  await togglePeer(false); await current.session.poll("!document.querySelector('[data-review-owner=seed]')");
  await browserCode("A"); await togglePeer(true); await until(() => current.browserHolds.length === 1, "Old browser activation did not enter module barrier");
  await togglePeer(false); await current.session.poll("!document.querySelector('[data-review-owner=A]')");
  await browserCode("B"); await togglePeer(true); await current.session.poll("!!document.querySelector('[data-review-owner=B]')");
   const nonce = await current.session.read('[data-review-owner=B]', "document.querySelector('[data-review-owner=B]').dataset.nonce");
  current.browserHolds[0].resolve(); await current.session.poll("document.querySelector('[data-retired-audit=A]')?.dataset.denied==='4'"); await delay(150);
  // Open and run the actual palette command via its native input/selection.
  await current.session.key("p", { modifiers: 2, code: "KeyP", windowsVirtualKeyCode: 80 });
  await current.session.poll("!!document.querySelector('#command-palette-title')");
  await fill(current.session, 'input[placeholder="Type a command…"]', "Inspect browser repair"); await current.session.key("Enter", { code: "Enter", windowsVirtualKeyCode: 13 });
  await current.session.poll("document.querySelector('[data-review-owner=B]')?.dataset.commands==='1'");
  if (await current.session.evaluate("!!document.querySelector('[title=\"Close sidebar\"]')?.getBoundingClientRect().width")) await current.session.click('[title="Close sidebar"]');
  await current.session.button("Edit", ".content-column"); await current.session.button("Source", ".content-column");
  await current.session.click(".cm-content"); await current.session.type("Browser replacement consumer\n"); await current.session.button("Save", ".content-column");
  await current.session.poll("document.querySelector('[data-review-owner=B]')?.dataset.events==='1'");
  assert((await Deno.readTextFile(`${current.vault}/Seed.md`)).includes("Browser replacement consumer"), "Replacement subscription probe has no actual saved note");
   const actual = await current.session.read(['[data-review-owner=B]', '[data-retired-audit=A]'], "({nonce:document.querySelector('[data-review-owner=B]')?.dataset.nonce,commands:document.querySelector('[data-review-owner=B]')?.dataset.commands,events:document.querySelector('[data-review-owner=B]')?.dataset.events,old:!!document.querySelector('[data-review-owner=A]'),audit:{...document.querySelector('[data-retired-audit=A]').dataset}})");
  assert(actual.nonce === nonce && !actual.old && !actual.audit.ghostEvent && !actual.audit.ghostTimer && !actual.audit.ghostInterval, "Retired activation affected B or created ghost delivery");
  await outcome("A/B activation", { nonce, commandExecutions: actual.commands, realSaveEvents: actual.events, oldOwnerRemoved: true });
  await outcome("retired registration", { deniedCreates: Number(actual.audit.denied), ghostDeliveries: 0, savedNoteObservedByB: true });

  const reversed = gateResponse("GET", "/_/api/plugin-host");
  const autoSwitch = '.plugin-policy-row [role=switch]';
  const autoIcon = `document.querySelector('${autoSwitch}')?.getAttribute('aria-checked')`;
  const autoDisabled = `document.querySelector('${autoSwitch}')?.disabled`;
  const offIcon = await current.peer.evaluate(autoIcon); assert(offIcon === "false", "Rendered auto-enable switch did not start off");
  await current.peer.click(autoSwitch); await until(() => reversed.response, "Old catalogue response not held");
  await finishPeerPolicy(`${autoIcon}!==${JSON.stringify(offIcon)}`, autoDisabled);
  await current.peer.click(autoSwitch);
  await finishPeerPolicy(`${autoIcon}===${JSON.stringify(offIcon)}`, autoDisabled);
  const newest = await catalog();
  await settings(current.session); await current.session.poll(`${autoIcon}===${JSON.stringify(offIcon)}`);
  await release(reversed); await delay(250);
  assert(await current.session.evaluate(`document.querySelector('[data-review-owner=B]')?.dataset.nonce===${JSON.stringify(nonce)} && ${autoIcon}===${JSON.stringify(offIcon)}`), "Reverse reply regressed current policy/browser owner");
  await capture("reversed-catalogue-current");
  await outcome("reversed catalogue", { heldRevision: JSON.parse(reversed.response.body).policy.revision, latestRevision: newest.policy.revision, effectiveAutoEnable: false, nonceRetained: nonce }); await finish();
  }

  if (selected("descriptor-settlement")) {
  await fixture("descriptor-settlement"); await settings(current.session, "plugin:review");
  await current.session.poll("document.querySelector('#settings-field-message')?.readOnly===false");
  const settingsGate = gateResponse("PUT", "/_/api/plugin-host/review/settings/preferences");
  await fill(current.session, "#settings-field-message", "D1 actual proposal"); await current.session.key("Enter", { code: "Enter", windowsVirtualKeyCode: 13 }); await until(() => settingsGate.response, "Settings PUT not held");
  assert(settingsGate.response.status === 200, "D1 did not actually persist");
  const preAck = [];
  async function observeD1(key, unavailable) {
    // Observe the primary page, not a peer's acknowledgement of a policy write.
    // The untouched sibling tab witnesses the new catalogue; the retained
    // preferences tab cannot, since its descriptor must still be D1.
    const fields = await current.session.poll(`(()=>{
      const unavailable = [...document.querySelectorAll('[data-declarative-recovery] [role=status]')]
        .some(row => row.textContent.startsWith('This page is unavailable.'));
      const published = document.querySelector('[data-settings-tab-id="plugin:review:publication"]')?.textContent.trim();
      if (unavailable !== ${unavailable} || (!unavailable && published !== ${JSON.stringify(key)})) return false;
      return [...document.querySelectorAll('#settings-field-message, #settings-field-d2, #settings-field-d3')]
        .map(field => [field.id, field.tagName, field instanceof HTMLInputElement ? field.value : field.textContent]);
    })()`);
    const expected = [["settings-field-message", unavailable ? "SPAN" : "INPUT", "D1 actual proposal"]];
    assert(!settingsGate.released && JSON.stringify(fields) === JSON.stringify(expected), `Definition replacement discarded D1 owner before settlement (${key}, unavailable=${unavailable}): ${JSON.stringify(fields)}`);
    preAck.push({ key, unavailable, fields });
  }
  for (const key of ["d2", "d3"]) {
    await togglePeer(false);
    await observeD1(key, true);
    current.manifest.settings = [current.descriptor(key), { ...current.descriptor("witness"), id: "publication", label: key }];
    await Deno.writeTextFile(`${current.pluginDir}/manifest.json`, JSON.stringify(current.manifest));
    await togglePeer(true);
    await until(async () => (await catalog()).plugins.find(plugin => plugin.id === "review").pages[0].fields[0].key === key, "Latest declared schema not installed");
    await observeD1(key, false);
  }
  await release(settingsGate); await current.session.poll("document.querySelector('#settings-field-d3')?.value==='d3-default' && document.querySelector('#settings-field-d3').readOnly===false && !document.querySelector('#settings-field-message, #settings-field-d2')");
  await fill(current.session, "#settings-field-d3", "D3 explicit consumer"); await current.session.key("Enter", { code: "Enter", windowsVirtualKeyCode: 13 });
  await until(async () => (await api("plugin-host/review/settings/preferences")).body.values.d3 === "D3 explicit consumer", "New-schema explicit commit did not persist");
  const storedSettings = JSON.parse(await Deno.readTextFile(`${current.state}/plugin-data/review/settings.json`));
  assert(JSON.stringify(storedSettings).includes("D3 explicit consumer"), "New schema has no actual disk consumer");
  assert(storedSettings.values.preferences.message === "D1 actual proposal", "New-schema save discarded the removed D1 field's stored data");
  await capture("descriptor-d3-authoritative"); await outcome("descriptor ACK/adoption", { latestDefinition: "d3", preAck, oldACKNotUsedAsNewData: true, authoritativeDefaultLoaded: true, explicitNewValue: "D3 explicit consumer", removedD1ValueRetained: true, storedSettings }); await finish();
  }

  if (selected("postponed-prompt")) {
  await fixture("postponed-prompt"); await settings(current.session, "core:access");
  const permissionGate = gateResponse("GET", "/_/api/plugin-host/review/permissions");
  assert((await api("plugin-host/review/commands/request", "POST", {})).status === 200, "Actual server request not admitted");
  await until(() => permissionGate.response, "Automatic permission load not reached");
  await current.session.button("Add existing account");
  // Complete the wizard's own Access GET and mounted initial-focus admission
  // before measuring whether the separately held permission reply moves it.
   await current.session.poll("!!document.querySelector('#access-login') && !document.querySelector('#access-login').disabled && document.querySelector('[data-modal-top=true] [role=dialog]')?.contains(document.activeElement)");
  const beforeFocus = await current.session.evaluate("({id:document.activeElement?.id,wizardOwnsFocus:document.querySelector('[data-modal-top=true] [role=dialog]')?.contains(document.activeElement),promptPresent:!!document.querySelector('#permission-request-title')})");
  await Deno.writeTextFile(`${current.directory}/wizard-focus-before.json`, JSON.stringify(beforeFocus, null, 2), { createNew: true });
  const focus = beforeFocus.id;
  await release(permissionGate); await delay(200);
  const afterFocus = await current.session.evaluate("({id:document.activeElement?.id,wizardOwnsFocus:document.querySelector('[data-modal-top=true] [role=dialog]')?.contains(document.activeElement),promptPresent:!!document.querySelector('#permission-request-title')})");
  await Deno.writeTextFile(`${current.directory}/wizard-focus-after.json`, JSON.stringify(afterFocus, null, 2), { createNew: true });
  assert(!afterFocus.promptPresent && afterFocus.wizardOwnsFocus && afterFocus.id === focus, "Late automatic load overtook wizard/focus");
  await capture("prompt-postponed-behind-access");
  await current.session.button('Cancel','[data-modal-top=true]'); await current.session.poll("!!document.querySelector('#permission-request-title')");
  const pending = (await api("plugin-host/review/permissions")).body;
  assert(pending.pendingRequests.length === 1 && !pending.approvedNetwork.length && !pending.allowNetwork && current.requests.filter(row => row.method === "POST" && row.path.includes("/decision")).length === 0, "Postponement deferred/denied/granted server state");
  assert(current.requests.filter(row => row.method === "GET" && row.path.endsWith("/permissions")).length >= 2, "Prompt reused cached failed/superseded admission");
  await capture("prompt-fresh-focus-owner");
  const logout = await logoutWithUnknownPermission(current.session);
  await outcome("postponed prompt", { requestId: pending.pendingRequests[0].id, noDecisionWrites: true, noApproval: true, wizardFocusRetained: true, freshAcceptedLoad: true, logout }); await finish();
  }

  assert(outcomes.length === selectedCases.reduce((sum, item) => sum + item.groups, 0) && outcomes.every(row => row.passed), "Incomplete native repair groups");
  await Deno.writeTextFile(`${artifacts}/summary.json`, JSON.stringify({ complete: true, outcomes, retainedRoots: fixtures.map(value => value.directory) }, null, 2), { createNew: true });
  console.log(`PLUGIN REVIEW REPAIRS OK (${outcomes.length} repair groups)`);
} catch (error) {
  try { await reportFailure(error, current); }
  catch (reportError) { throw new AggregateError([error, reportError], "Repair failure and report failed", { cause: error }); }
  throw error;
}
});
