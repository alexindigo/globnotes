// R19 consumers: real account, editor-created qualified drafts and reused Note.
// Browser storage is observed only; the product owns every write and retirement.
import { assert, assertEquals } from "@std/assert";
import { identityOwnerKey } from "../../../shared/identity_session.ts";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { showSidebar } from "../e2e/sidebar-navigation-native.mjs";

const sourceText = "[...document.querySelectorAll('.cm-content .cm-line')].map(line=>line.textContent).join('\\n')";
const modal = '[data-modal-top="true"]';
const noteRoot = ".content-column > .overflow-y-auto > .h-full";

async function replaceSource(s, text) {
  await s.click(".cm-content[contenteditable=true]");
  await s.key("a", { modifiers: 2, code: "KeyA", windowsVirtualKeyCode: 65 });
  if (text === "") await s.key("Backspace", { windowsVirtualKeyCode: 8 });
  else await s.type(text);
  await s.poll(`!!document.querySelector('.cm-content') && ${sourceText}===${JSON.stringify(text)}`);
}

function draftRecords(key) {
  return `[['local',localStorage],['session',sessionStorage]].flatMap(([storage,store])=>{
    const bytes=store.getItem(${JSON.stringify(key)});
    return bytes===null?[]:[{storage,key:${JSON.stringify(key)},bytes}];
  })`;
}

async function storedDraft(s, key, value, base) {
  const records = await s.poll(`(()=>{const records=${draftRecords(key)};
    return records.length===1 && JSON.parse(records[0].bytes).value===${JSON.stringify(value)} ? records : false;
  })()`);
  const record = JSON.parse(records[0].bytes);
  assertEquals({ value: record.value, base: record.base }, { value, base });
  assert(Number.isSafeInteger(record.order) && record.order > 0, "Draft must have production custody order");
  return records;
}

async function leaveWithDraft(f, path) {
  const s = f.session;
  // A real full-document departure retains the draft, unlike explicit Discard.
  await s.evaluate("window.s05LeavingDocument = true");
  let dialog;
  const stop = s.page.onEvent(({ method, params }) => {
    if (method === "Page.javascriptDialogOpening" && params.type === "beforeunload") {
      dialog = s.send("Page.handleJavaScriptDialog", { accept: true });
      dialog.catch(() => {});
    }
  });
  try {
    await s.goto(f.url(path));
    await s.poll(`window.s05LeavingDocument===undefined && location.pathname===${JSON.stringify(path)} && !!document.querySelector('.toast-viewer')`);
    await dialog;
  } finally { stop(); }
}

function observeNoteWrites(s) {
  const writes = [];
  const stop = s.page.onEvent(({ method, params }) => {
    if (method === "Network.requestWillBeSent" && ["PATCH", "POST"].includes(params.request.method)) {
      const { pathname: path, search: query } = new URL(params.request.url);
      if (path.startsWith("/_/api/notes")) writes.push({ id: params.requestId,
        method: params.request.method, path, query,
        body: JSON.parse(params.request.postData) });
    }
    const write = writes.find(write => write.id === params.requestId);
    if (write && method === "Network.responseReceived") write.status = params.response.status;
    if (write && method === "Network.loadingFinished") write.finished = true;
  });
  return { writes, stop };
}

export async function noteRecoveryChoice(f, { draft, decision }) {
  const s = f.session;
  const origin = await s.evaluate("({origin:location.origin,secure:isSecureContext})");
  assert(origin.origin.startsWith("http://") && origin.secure === false, "Recovery requires ordinary insecure HTTP");
  const config = await f.api("config?vault=globnotes");
  assertEquals(config.status, 200);
  assertEquals(config.body.principal.kind, "account");
  const scope = encodeURIComponent(JSON.stringify(["", identityOwnerKey(config.body)]));
  const a = "Recovery-A", b = "Recovery-B";
  const aKey = `globnotes:draft:identity:${scope}:${a}`, bKey = `globnotes:draft:identity:${scope}:${b}`;
  const aSaved = "# A saved\n";
  const aDraft = "A retained first\n\nA retained middle\n\nA retained last\n";
  const base = "B original first\n\nB middle\n\nB original last\n\n[Recover B](#source:L1)\n";
  const current = base.replace("B original last", "B server last");
  const chosenBase = decision === "Resume Draft" ? base : current;
  const chosenEdit = chosenBase.replace("B original first", "B chosen first");
  const saved = current.replace("B original first", "B chosen first");
  assertEquals((await f.api("notes", "POST", { path: a, content: aSaved })).status, 200);
  assertEquals((await f.api("notes", "POST", { path: b, content: base })).status, 200);

  // Establish B's exact base through a real editor session, including empty text.
  await s.goto(f.url(`/${b}`));
  await s.poll("document.querySelector('.toast-viewer')?.textContent.includes('B original first')");
  await f.edit("B temporary edit");
  await replaceSource(s, draft);
  const bRecords = await storedDraft(s, bKey, draft, base);
  await leaveWithDraft(f, `/${a}`);
  assertEquals(await s.evaluate(draftRecords(bKey)), bRecords);
  // Current saved content now differs from the retained draft's original base.
  assertEquals((await f.api(`notes/${b}`, "PATCH", {
    newPath: b, newContent: current, baseContent: base,
  })).status, 200);

  await f.edit("A first revision");
  await f.edit("A second revision");
  await f.edit(aDraft);
  const aRecords = await storedDraft(s, aKey, aDraft, aSaved);
  await leaveWithDraft(f, `/${a}`);
  // Cancel preserves A while the same mounted Note subsequently selects B.
  await s.button("Edit", ".content-column");
  await s.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Draft Detected')");
  await s.button("Cancel", modal);
  await s.poll("!document.querySelector('[data-modal-top=true]') && !!document.querySelector('.toast-viewer') && !document.querySelector('.cm-content')");
  assertEquals(await s.evaluate(draftRecords(aKey)), aRecords);
  const before = await s.evaluate(`(()=>{
    window.s05NoteRoot=document.querySelector(${JSON.stringify(noteRoot)});
    if(!window.s05NoteRoot)throw Error('Missing Note-owned loading root');
    window.s05Document=performance.timeOrigin;
    return history.length;
  })()`);
  // The sidebar owns cross-note router navigation. The rendered same-page
  // source link then exercises the app fragment inside that reused Note.
  await showSidebar(s);
  await s.click(`aside a[href="/${b}"]`);
  await s.poll(`location.pathname==='/${b}' && !!document.querySelector('.toast-viewer a[href="#source:L1"]')`);
  if (await s.evaluate("document.querySelector('aside [title=\"Close sidebar\"]')?.getBoundingClientRect().width>0")) {
    await s.click('aside [title="Close sidebar"]');
  }
  await s.click('.toast-viewer a[href="#source:L1"]');
  await s.poll(`location.pathname==='/${b}' && document.querySelector('[data-modal-top=true]')?.textContent.includes('Draft Detected')`);
  assertEquals(await s.evaluate(`({reused:window.s05NoteRoot===document.querySelector(${JSON.stringify(noteRoot)}) && window.s05NoteRoot.isConnected,
    sameDocument:window.s05Document===performance.timeOrigin,hash:location.hash,history:history.length,
    editor:!!document.querySelector('.cm-content,.ProseMirror')})`),
  { reused: true, sameDocument: true, hash: "#source:L1", history: before + 2, editor: false });
  assertEquals(await s.evaluate(draftRecords(aKey)), aRecords);
  assertEquals(await s.evaluate(draftRecords(bKey)), bRecords);
  await s.button(decision, modal);
  const selected = decision === "Resume Draft" ? draft : current;
  await s.poll(`!document.querySelector('[data-modal-top=true]') && !!document.querySelector('.cm-content') && ${sourceText}===${JSON.stringify(selected)}`);
  // Focus exposes the pending fragment's selected line without moving its caret.
  await s.evaluate("document.querySelector('.cm-content').focus()");
  const fragment = await s.poll(`getSelection().toString()===${JSON.stringify(selected.split("\n")[0])} &&
    ({hash:location.hash,history:history.length,selection:getSelection().toString(),wysiwyg:!!document.querySelector('.ProseMirror')})`);
  assertEquals(fragment,
    { hash: "#source:L1", history: before + 2, selection: selected.split("\n")[0], wysiwyg: false });
  assertEquals(await s.evaluate(draftRecords(aKey)), aRecords);
  assertEquals(await s.evaluate(draftRecords(bKey)), decision === "Resume Draft" ? bRecords : []);

  const observed = observeNoteWrites(s);
  try {
    await replaceSource(s, chosenEdit);
    await s.button("Save", ".content-column");
    await waitUntil(() => observed.writes.length === 1 && observed.writes[0].finished ? done() : pending({ writes: observed.writes }),
      { label: "R19 chosen B save acknowledgement finishes" });
    assertEquals(observed.writes.map(({ method, path, query, body, status }) => ({ method, path, query, body, status })), [{
      method: "PATCH", path: `/_/api/notes/${b}`, query: "?file_refs=none&vault=globnotes",
      body: { newPath: b, newContent: chosenEdit, baseContent: chosenBase }, status: 200,
    }]);
    const response = await s.send("Network.getResponseBody", { requestId: observed.writes[0].id });
    const receipt = JSON.parse(response.base64Encoded ? atob(response.body) : response.body);
    assertEquals({ path: receipt.path, content: receipt.content }, { path: b, content: saved });
    if (decision === "Resume Draft") assertEquals(receipt.saveResult.status, "merged");
    await s.poll(`${sourceText}===${JSON.stringify(saved)} && (${draftRecords(bKey)}).length===0`);
    assertEquals(await Deno.readTextFile(`${f.vault}/${b}.md`), saved);
    assertEquals(await Deno.readTextFile(`${f.vault}/${a}.md`), aSaved);
    const read = await f.api(`notes/${b}`);
    assertEquals([read.status, read.body.path, read.body.content], [200, b, saved]);
    assertEquals(await s.evaluate(draftRecords(aKey)), aRecords);

    // Full reopen consumes persisted B, with no resurrected recovery prompt.
    await s.goto(f.url(`/${b}`));
    await s.poll("document.querySelector('.toast-viewer')?.textContent.includes('B chosen first')");
    await s.button("Edit", ".content-column");
    await s.poll(`!!document.querySelector('.cm-content') && ${sourceText}===${JSON.stringify(saved)}`);
    assertEquals(await s.evaluate("!!document.querySelector('[data-modal-top=true]')"), false);
    assertEquals(await s.evaluate(draftRecords(bKey)), []);
    assertEquals(await Deno.readTextFile(`${f.vault}/${b}.md`), saved);
    assertEquals(observed.writes.length, 1, "Reopen must not write another note");
  } finally { observed.stop(); }

  // A is still recoverable by its actual consumer. Button entry preserves push
  // intent too: the modal waits at the view URL, Resume pushes one source entry.
  await s.goto(f.url(`/${a}`));
  await s.poll("document.querySelector('.toast-viewer')?.textContent.includes('A saved')");
  assertEquals(await s.evaluate(draftRecords(aKey)), aRecords);
  const aHistory = await s.evaluate("history.length");
  await s.button("Edit", ".content-column");
  await s.poll("document.querySelector('[data-modal-top=true]')?.textContent.includes('Draft Detected')");
  assertEquals(await s.evaluate("({hash:location.hash,history:history.length})"), { hash: "", history: aHistory });
  await s.button("Resume Draft", modal);
  await s.poll(`!!document.querySelector('.cm-content') && ${sourceText}===${JSON.stringify(aDraft)}`);
  assertEquals(await s.evaluate("({hash:location.hash,history:history.length})"), { hash: "#source", history: aHistory + 1 });
  assertEquals(await s.evaluate(draftRecords(aKey)), aRecords);
  assertEquals(await Deno.readTextFile(`${f.vault}/${a}.md`), aSaved);
  return { name: `note-recovery:${draft === "" ? "empty" : "nonempty"}:${decision}`, passed: true,
    origin, reusedNote: true, chosenEditorAndBase: true, retainedARecovered: true,
    savedDiskAndReopened: true, fragmentLineAndPush: true };
}
