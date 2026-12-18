// VM-only native input + a guest-owned response gate around the real server.
import { nativeSession } from "./native-cdp-session.mjs";
import { createNoteResponseGate } from "./native-response-gate.mjs";
import { finalizeNativeCase } from "./native-case-finalization.mjs";
import { bootServer, parseArguments } from "./harness-helpers.mjs";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { instancePlugins, nativeAccountScenario, nativeFixtureInput } from "./config-fixture.mjs";
import { signInNative, openNativeSettings } from "./settings-access-native.mjs";
import { directoryNames } from "../helpers/directory-names.mjs";

let options;
try { options = parseArguments(Deno.args); } catch (error) { console.error(error.message); Deno.exit(2); }
if (options.help) { console.log("Usage: note-save-fifo.mjs --artifacts <directory>"); Deno.exit(0); }
if (!options.artifacts) { console.error("--artifacts is required"); Deno.exit(2); }
const artifacts = options.artifacts;
try { await Deno.mkdir(artifacts, { mode: 0o700 }); }
catch (error) {
  if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
  if (directoryNames(artifacts).length) throw new Error("Artifact destination is not empty");
}
const owned = [];
const outcomes = [];
let current, failure;
const assert = (condition, detail) => { if (!condition) throw new Error(detail); };
const wait = predicate => waitUntil(() => predicate() ? done() : pending({ condition: String(predicate) }), { label: "Proxy consumer observation", intervalMs: 30 });

async function setup(label, { password = false, create = false } = {}) {
  const directory = `${artifacts}/${label}`;
  await Deno.mkdir(directory);
  const vault = await Deno.makeTempDir({ prefix: `fifo-${label}-vault-` });
  const state = await metadataDirectory({ prefix: `fifo-${label}-state-` });
  await Deno.writeTextFile(`${vault}/NoteA.md`, "Seed content.\n");
  const scenario = nativeAccountScenario(password ? { account: { login: "fifo-user", password: "fifo-secret" } } : {});
  const fixtureInput = await nativeFixtureInput(scenario);
  await Deno.mkdir(`${instancePlugins(state)}/fifo-guard`, { recursive: true });
  await Deno.writeTextFile(`${instancePlugins(state)}/fifo-guard/manifest.json`, JSON.stringify({ id: "fifo-guard", runtime: { server: "service.js" }, hooks: ["pre-save"] }));
  await Deno.writeTextFile(`${instancePlugins(state)}/fifo-guard/service.js`, "export function activate(ctx) { ctx.hooks.on('pre-save', fact => (fact.proposed?.content ?? '').includes('FIFO-GUARD') ? {cancel:true,reason:'FIFO guard protection'} : {cancel:false}); }");
  const server = await bootServer(vault, state, { ...fixtureInput, env: { TMPDIR:Deno.env.get('TMPDIR') }, logsDir: directory });
  current = { label, directory, vault, state, server, records: [], baseUrl: server.baseUrl };
  owned.push(current);
  const session = await nativeSession({ port: Number(Deno.env.get("CDP_PORT") ?? 9333) }); current.session = session;
  const gate = await createNoteResponseGate(session, { methods: ["POST", "PATCH"] });
  const baseUrl = server.baseUrl;
  Object.assign(current, { gate, records: gate.records, baseUrl, maxActive: gate.maxActive });
  await session.goto(`${baseUrl}/${create ? "_/new" : "NoteA"}`);
  if (password) await signInNative(session, server, { login: "fifo-user", password: "fifo-secret" }, { returnPath: "/NoteA" });
  await session.poll(create ? "!!document.querySelector('.cm-content')" : "!!document.querySelector('.toast-viewer')");
  if (!create) { await session.button("Edit", ".content-column"); await session.button("Source", ".content-column"); }
  if (create) {
    await session.click('input[placeholder="Title"]'); await session.key("a", { modifiers: 2, code: "KeyA", windowsVirtualKeyCode: 65 }); await session.type("FifoCreated");
  }
  await session.poll("!!document.querySelector('.cm-content')");
  // FIFO_FONT_READY_PRECONDITION_START
  // Measure native Save only after its actual local label face has settled.
  await session.poll("[...document.querySelectorAll('.content-column button')].some(el=>el.textContent.trim()==='Save' && el.getBoundingClientRect().width)");
  const descriptor = await session.poll(`(() => {
    const button=[...document.querySelectorAll('.content-column button')].find(el=>el.textContent.trim()==='Save');
    const label=button?.querySelector('span');
    if(!label)return false;
    const css=getComputedStyle(label),family=css.fontFamily.split(',')[0].trim().replace(/['"]/g,'');
    const font=css.fontStyle+' '+css.fontWeight+' '+css.fontSize+' '+css.fontFamily;
    return {font,family};
  })()`);
  const fontReadiness = await session.evaluate(`(async () => {
    const {font,family}=${JSON.stringify(descriptor)};
    const faces=await document.fonts.load(font,'Save');
    await document.fonts.ready;
    if(!faces.length || faces.some(face=>face.status!=='loaded' || face.family.replace(/['"]/g,'')!==family))
      throw Error('Matching local Save label faces did not load');
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    return {font,faces:faces.map(face=>({family:face.family,weight:face.weight,style:face.style,status:face.status}))};
  })()`);
  await Deno.writeTextFile(`${directory}/font-ready.json`, JSON.stringify(fontReadiness, null, 2));
  // FIFO_FONT_READY_PRECONDITION_END
  return current;
}

async function text(value, mode = "Source") {
  const { session } = current;
  if (mode === "Preview") await session.button("Source", ".content-column");
  else await session.button(mode, ".content-column");
  const selector = mode === "WYSIWYG" ? ".ProseMirror[contenteditable=true] > p" : ".cm-content[contenteditable=true]";
  await session.poll(`!!document.querySelector(${JSON.stringify(selector)})`);
  await session.click(selector);
  await session.key("a", { modifiers: 2, code: "KeyA", windowsVirtualKeyCode: 65 });
  await session.type(value);
  await session.poll(`document.querySelector(${JSON.stringify(mode === "WYSIWYG" ? ".ProseMirror" : ".cm-content")})?.textContent.includes(${JSON.stringify(value)})`);
  if (mode === "Preview") { await session.button("Preview", ".content-column"); await session.poll(`document.querySelector('.preview-buffer')?.textContent.includes(${JSON.stringify(value)})`); }
}
async function save() { await current.session.button("Save", ".content-column"); }
async function request(index) { await wait(() => current.records[index]?.backendStatus !== undefined); return current.records[index]; }
async function release(index, fault = false) { const item = await request(index); item.fault = fault; await item.release(); }
const editableText = () => current.session.evaluate("document.querySelector('.cm-content,.ProseMirror,.preview-buffer')?.textContent");
const paused = () => current.session.poll("document.querySelector('[data-note-save-status]')?.textContent.toLowerCase().includes('paused')");
async function snapshot(name) {
  const { session, directory } = current;
  const page = await session.evaluate("({url:location.href,body:document.body.innerText,active:document.activeElement?.tagName,buttons:[...document.querySelectorAll('.content-column button')].map(el=>({text:el.textContent.trim(),disabled:el.disabled,busy:el.getAttribute('aria-busy'),rect:el.getBoundingClientRect().toJSON()}))})");
  await Deno.writeTextFile(`${directory}/${name}.json`, JSON.stringify(page, null, 2));
  const { data } = await session.send("Page.captureScreenshot", { format: "png" });
  await Deno.writeFile(`${directory}/${name}.png`, Uint8Array.from(atob(data), char => char.charCodeAt(0)));
}
async function finishCase() {
  const resource = current;
  assert(resource.session.errors.length === 0, "Unexpected browser exception");
  await snapshot("outcome");
  await Deno.writeTextFile(`${resource.directory}/requests.json`, JSON.stringify({ maxActive: resource.maxActive(), records: resource.records.map(({ release, released, ...record }) => record), errors: resource.session.errors, events: resource.session.events, targetId: resource.session.targetId, browserContextId: resource.session.browserContextId }, null, 2));
  outcomes.push({ name: resource.label, passed: true }); console.log(`ok: ${resource.label}`);
  await resource.gate.close(); await resource.session.close(); await resource.server.close();
  resource.closed = true;
}

try {
  for (const mode of ["Source", "WYSIWYG", "Preview"]) {
    await setup(`abc-${mode.toLowerCase()}`);
    await text("FIFO-A", mode);
     const geometry = await current.session.poll("(() => {const button=[...document.querySelectorAll('.content-column button')].find(el=>el.textContent.trim()==='Save'),svg=button?.querySelector('svg');if(!svg)return false; return {button:button.getBoundingClientRect().toJSON(),svg:svg.getBoundingClientRect().toJSON(),cssWidth:getComputedStyle(svg).width,cssHeight:getComputedStyle(svg).height,viewBox:svg.getAttribute('viewBox')};})()");
    await save(); await request(0);
     const activity = await current.session.poll("(() => {const button=[...document.querySelectorAll('.content-column button')].find(el=>el.textContent.trim()==='Save'),svg=button?.querySelector('svg');if(!svg)return false; return {disabled:button.disabled,busy:button.getAttribute('aria-busy'),animation:getComputedStyle(svg).animationName,button:button.getBoundingClientRect().toJSON(),svg:svg.getBoundingClientRect().toJSON(),cssWidth:getComputedStyle(svg).width,cssHeight:getComputedStyle(svg).height,viewBox:svg.getAttribute('viewBox')};})()");
    assert(!activity.disabled && activity.busy === "true" && activity.animation.includes("spin"), "Save activity is missing or Save disabled");
    await Deno.writeTextFile(`${current.directory}/geometry.json`, JSON.stringify({ geometry, activity }, null, 2)); await snapshot("saving");
    // Rotation changes the axis-aligned visual bounding box, not its layout
    // slot. Check fixed CSS/viewBox and button dimensions; retain both rects.
    assert(activity.cssWidth === geometry.cssWidth && activity.cssHeight === geometry.cssHeight && activity.viewBox === geometry.viewBox && Math.abs(activity.button.width - geometry.button.width) < 0.5 && Math.abs(activity.button.height - geometry.button.height) < 0.5, "Spinner changed its icon-slot geometry");
    await text("FIFO-B", mode); await save(); await text("FIFO-C", mode); await save(); await text("FIFO-D", mode);
    await current.session.poll("document.querySelector('[data-note-save-status]')?.textContent.includes('2 queued')");
    assert(current.records.length === 1, "B/C reached the server before A acknowledgement");
    await release(0); await request(1); assert((await editableText()).includes("FIFO-D"), "A replaced newer D");
    await release(1); await request(2); await release(2);
    await current.session.poll("!document.querySelector('.content-column .animate-spin')");
    assert(current.maxActive() === 1, "Foreground requests overlapped");
    const bodies = current.records.map(item => item.body.newContent);
    assert(bodies.length === 3 && bodies[0].includes("FIFO-A") && bodies[1].includes("FIFO-B") && bodies[2].includes("FIFO-C"), "FIFO request snapshots changed or were skipped");
    assert((await editableText()).includes("FIFO-D"), "Final acknowledgement replaced unsent D");
    const api = await (await fetch(`${current.server.baseUrl}/_/api/notes/NoteA`, { signal: AbortSignal.timeout(5000) })).json();
    const disk = await Deno.readTextFile(`${current.vault}/NoteA.md`);
    assert(disk === api.content && disk.includes("FIFO-C") && !disk.includes("FIFO-D"), "API/disk consumer does not contain exactly acknowledged C");
    await finishCase();
  }
  await setup("duplicate-keyboard"); await text("FIFO-equal"); await save(); await request(0);
  // Enter activates a focused native button via its character event. The
  // keyDown-only helper is sufficient for shortcuts but does not emit that.
  for (const type of ["keyDown", "keyUp"]) await current.session.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r", unmodifiedText: "\r" } : {}) });
  assert(current.records.length === 1, "Equal keyboard Save sent another mutation");
  await release(0); await current.session.poll("!document.querySelector('.content-column .animate-spin')");
  await save(); assert(current.records.length === 1, "Acknowledged equal Save sent another mutation"); await finishCase();

  await setup("creation-lineage", { create: true });
  await text("FIFO-create-A"); await save(); await request(0); await text("FIFO-create-B"); await save(); await text("FIFO-create-D");
  await release(0); await request(1);
  assert(current.records[0].method === "POST" && current.records[1].method === "PATCH" && current.records[1].path.endsWith("/FifoCreated"), "Creation lineage performed a second POST or stale PATCH");
  await release(1); await current.session.poll("location.pathname === '/FifoCreated' && !document.querySelector('.content-column .animate-spin')");
  assert((await editableText()).includes("FIFO-create-D"), "Canonical creation route reset the editor"); await finishCase();

  await setup("rename-lineage"); await text("FIFO-rename-A");
  await current.session.click('input[placeholder="Title"]'); await current.session.key("a", { modifiers: 2, code: "KeyA", windowsVirtualKeyCode: 65 }); await current.session.type("Q");
  await current.session.key("Enter", { windowsVirtualKeyCode: 13 }); await request(0); await text("FIFO-rename-B"); await save();
  await release(0); await request(1);
  assert(current.records[1].path.endsWith("/Q") && current.records[1].body.newPath === "Q", "Queued rename used stale identity");
  await release(1); await current.session.poll("location.pathname === '/Q' && !document.querySelector('.content-column .animate-spin')"); await finishCase();

  for (const fault of [false, true]) {
    await setup(fault ? "unknown-after-commit" : "known-guard-rejection");
    await text(fault ? "FIFO-A" : "FIFO-GUARD"); await save(); const a = await request(0);
    await text("FIFO-held-B"); await save(); await text("FIFO-new-D");
    await release(0, fault); await paused(); await save();
    await current.session.poll("document.querySelector('[data-note-save-status]')?.textContent.includes('2 held saves')");
    assert(current.records.length === 1 && (await editableText()).includes("FIFO-new-D"), "Paused work was retried, dispatched or lost");
    assert(a.backendStatus === (fault ? 200 : 409), "Controlled failure lacks its real producer result"); await finishCase();
  }
  for (const action of ["logout", "finish"]) {
    await setup(`pending-${action}`, { password: true }); await text("FIFO-pending-A"); await save(); await request(0);
    await current.session.evaluate("window.__fifoToken = sessionStorage.getItem('globnotes:session:root'); true");
    await openNativeSettings(current.session, "core:account");
    if (action === "logout") await current.session.button("Log out");
    else {
      await current.session.poll("!!document.querySelector('#account-current-password')");
      for(const [selector,value] of [['#account-current-password','fifo-secret'],['#account-new-password','fifo-private'],['#account-confirm-password','fifo-private']]){await current.session.click(selector);await current.session.type(value);}
      await current.session.button('Change password');
      const handoff = await current.session.poll(`(() => {
        const preparing = document.querySelector('#account-status')?.textContent.trim() === 'Preparing to change your credentials...';
        const confirmationOpen = [...document.querySelectorAll('[role=dialog] h2')].some(title => title.textContent.trim() === 'Change password and log out?');
        const saving = document.querySelector('[data-note-save-status]')?.textContent.startsWith('Saving...') === true;
        return (preparing || confirmationOpen) && { preparing, confirmationOpen, saving };
      })()`);
      assert(handoff.preparing && handoff.saving && !handoff.confirmationOpen, `Password handoff did not wait for Save acknowledgement: ${JSON.stringify(handoff)}`);
    }
    assert(await current.session.evaluate("sessionStorage.getItem('globnotes:session:root') === window.__fifoToken && !!document.querySelector('.cm-content')"), "Pending handoff revoked credentials/editor");
    await release(0);
    if(action==='finish'){await current.session.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Change password and log out?')");await current.session.button('Change and log out','[data-modal-top=true]');}
    await current.session.poll("!!document.querySelector('#identity-login-name') && sessionStorage.getItem('globnotes:session:root') === null");
    const disk = await Deno.readTextFile(`${current.vault}/NoteA.md`); assert(disk.includes("FIFO-pending-A"), "Handoff did not wait for acknowledged disk content");
    if(action==='finish'){const response=await fetch(current.server.baseUrl+'/_/api/token',{method:'POST',body:JSON.stringify({username:'fifo-user',password:'fifo-private'})});assert(response.status===200,'Credential transition persisted only after save');await response.body?.cancel();}
    await finishCase();
  }
  console.log("NOTE SAVE FIFO OK");
} catch (error) { failure = error; console.error(`FAIL: ${error.message}`); }
finally {
  await finalizeNativeCase({ error: failure, report: async () => {
    await Deno.writeTextFile(`${artifacts}/summary.json`, JSON.stringify({ outcomes, failure: failure?.message, current: current && { name: current.label, targetId: current.session?.targetId, browserContextId: current.session?.browserContextId, baseUrl: current.baseUrl, serverPid: current.server.pid, vault: current.vault, state: current.state }, requests: current?.records.map(({ release, released, ...record }) => record) }, null, 2));
    if (failure && current?.session && !current.closed) await snapshot("failure");
  }, cleanup: owned.filter(resource => !resource.closed).flatMap(resource => [
    () => resource.gate?.close(), () => resource.session?.close(), () => resource.server.close(), () => { resource.closed = true; },
  ]) });
}
if (failure) throw failure;
import { metadataDirectory } from "./config-fixture.mjs";
