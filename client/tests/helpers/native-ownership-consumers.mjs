// S03 consumers use real account, conflict and access endpoints. CDP holds only
// an admitted request; it never manufactures a server refusal or comparison.
import { assert, assertEquals } from "@std/assert";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";
import { signInNative } from "../e2e/settings-access-native.mjs";

async function ordinaryOrigin(f) {
  const origin = await f.session.evaluate("({ origin: location.origin, secure: isSecureContext })");
  assert(origin.origin.startsWith("http://") && origin.secure === false, "Consumer requires ordinary insecure HTTP");
  return origin;
}

async function signIn(f, login, password, expectReload = false) {
  const s = f.session;
  await s.poll("!!document.querySelector('#identity-login-name')");
  if (!await s.evaluate("document.querySelector('.identity-login input[type=checkbox]').checked")) {
    await s.click('.identity-login input[type=checkbox]');
  }
  const accepted = await signInNative(s, { baseUrl: f.url("") }, { login, password }, { expectReload });
  if (expectReload) {
    await s.evaluate("window.s03OldDocument = true");
    // Reload is an actual document departure while this merge still owns its
    // unload protection. Complete the browser's confirmation as a user would.
    let dialog;
    const stop = s.page.onEvent(({ method, params }) => {
      if (method === "Page.javascriptDialogOpening" && params.type === "beforeunload") {
        dialog = s.send("Page.handleJavaScriptDialog", { accept: true });
        dialog.catch(() => {});
      }
    });
    try {
      await s.button("Reload", "[data-sticky-toast]");
      await s.poll("window.s03OldDocument === undefined && !document.querySelector('[data-sticky-toast]')");
      await dialog;
    } finally { stop(); }
    assert(await s.evaluate("performance.getEntriesByType('navigation')[0]?.type === 'reload'"), "Account replacement did not reload the document");
  }
  await f.readToken(login);
  return accepted;
}

async function revoke(f, login, password) {
  const token = await f.readToken(login), before = await f.api("account", "GET", undefined, token);
  assertEquals(before.status, 200);
  const next = password + "-rotated";
  const changed = await f.api("account", "PATCH", { currentPassword: password, newPassword: next,
    revision: before.body.credentialRevision, updateId: crypto.randomUUID() }, token);
  assert(changed.status === 200 && changed.body.requiresLogin, "Password change must revoke the admitted credential");
  assertEquals((await f.api("auth-check", "GET", undefined, token)).status, 401);
  return next;
}

async function conflict(f, label) {
  const base = "first\n\nmiddle\n\nlast\n", outside = `outside ${label}\n\nmiddle\n\nlast\n`, mine = `mine ${label}\n\nmiddle\n\nlast\n`;
  const created = await f.api("notes", "POST", { path: label, content: base });
  assertEquals(created.status, 200);
  await Deno.writeTextFile(`${f.vault}/${label}.md`, outside);
  const saved = await f.api(`notes/${label}`, "PATCH", { newPath: label, newContent: mine, baseContent: base });
  assert(saved.status === 200 && saved.body.saveResult?.status === "conflict", "Fixture must create an actual overlapping save");
  const listing = await f.api("conflicts");
  const row = listing.body.conflicts.find(row => row.copyPath === saved.body.path + ".md");
  assert(row, "Actual conflict record missing");
  await f.session.goto(f.url(`/_/conflicts/${row.id}`));
  await f.session.poll(`document.querySelector('[aria-label="Original source"]')?.textContent===${JSON.stringify(outside)} && document.querySelector('[aria-label="Conflict copy source"]')?.textContent===${JSON.stringify(mine)}`);
  return { ...row, outside, mine };
}

async function merge(f, text) {
  await f.session.button("Edit a merge", ".conflicts-page");
  await f.fill("#conflict-merge", text);
}

function draftsExpression() {
  return "Object.fromEntries(Object.keys(localStorage).filter(key=>key.startsWith('globnotes:conflict-draft:')).map(key=>[key,localStorage.getItem(key)]))";
}

export async function conflictDraftOwnership(f) {
  const s = f.session, origin = await ordinaryOrigin(f);
  await signIn(f, f.login, f.password);
  const row = await conflict(f, "Owned-merge"), text = "A alone owns this remembered merge.\n";
  await merge(f, text);
  const stored = await s.evaluate(draftsExpression());
  assertEquals(Object.keys(stored).length, 1);
  assertEquals(JSON.parse(Object.values(stored)[0]).content, text);
  const aPassword = await revoke(f, f.login, f.password);
  await s.poll("!!document.querySelector('[data-reauthentication]')");
  assertEquals(await s.evaluate("document.querySelector('#conflict-merge')?.value"), text);
  await signIn(f, "bob", "bob-password", true);
  await s.poll("!!document.querySelector('.conflict-comparison')");
  assert(!await s.evaluate("!!document.querySelector('#conflict-merge') || document.querySelector('.conflicts-page').textContent.includes('Resume draft')"), "B received A's draft");
  assert(!await s.evaluate(`document.querySelector('.conflicts-page').textContent.includes(${JSON.stringify(text.trim())})`), "B disclosed A's retained merge text");
  assertEquals(await s.evaluate(draftsExpression()), stored);
  // B's own discard must neither claim nor clear A's remembered bytes.
  await merge(f, "B disposable draft\n");
  await s.button("Cancel merge", ".conflicts-page");
  await s.button("Discard draft", "[role=dialog]");
  assertEquals(await s.evaluate(draftsExpression()), stored);
  await merge(f, "B retained while switching back\n");
  await revoke(f, "bob", "bob-password");
  await s.poll("!!document.querySelector('[data-reauthentication]')");
  await signIn(f, f.login, aPassword, true);
  await s.button("Resume draft", ".conflicts-page");
  await s.poll(`document.querySelector('#conflict-merge')?.value===${JSON.stringify(text)}`);
  const recovered = await s.evaluate(draftsExpression());
  for (const [key, bytes] of Object.entries(stored)) assertEquals(recovered[key], bytes);
  assertEquals(await Deno.readTextFile(`${f.vault}/${row.path}`), row.outside);
  assertEquals(await Deno.readTextFile(`${f.vault}/${row.copyPath}`), row.mine);
  assertEquals((await f.api(`conflicts/${row.id}`)).body.state, "open");
  return { name: "same-browser-conflict-draft-aba", passed: true, origin, sameBrowserABA: true, rememberedDraftRecovered: true, otherOwnerDiscardIsolated: true };
}

export async function conflictRefusal(f) {
  const s = f.session, origin = await ordinaryOrigin(f), row = await conflict(f, "Refused-merge");
  const text = "Exact admitted conflict payload after real password revocation.\n";
  await merge(f, text);
  const shown = await f.api(`conflicts/${row.id}`);
  assertEquals(shown.status, 200);
  const endpoint = f.url(`/_/api/conflicts/${row.id}/resolve?vault=globnotes`), writes = [];
  let held;
  const stop = s.page.onEvent(({ method, params }) => {
    if (method === "Fetch.requestPaused") held = params;
    if (method === "Network.requestWillBeSent" && params.request.url === endpoint) writes.push({ id: params.requestId, raw: params.request.postData });
    const write = writes.find(write => write.id === params.requestId);
    if (write && method === "Network.responseReceived") write.status = params.response.status;
    if (write && method === "Network.loadingFinished") write.finished = true;
  });
  try {
    await s.send("Fetch.enable", { patterns: [{ urlPattern: endpoint, requestStage: "Request" }] });
    await s.button("Save merge", ".conflicts-page"); await s.button("Save merge", "[role=dialog]");
    await waitUntil(() => held ? done() : pending(), { label: "conflict admitted before password revocation" });
    assertEquals(held.request.method, "POST");
    assertEquals(JSON.parse(held.request.postData), { action: "merge", revision: shown.body.revision,
      base: { original: { kind: "version", version: shown.body.original.version }, copy: { kind: "version", version: shown.body.copy.version } }, content: text });
    const password = await revoke(f, f.login, f.password);
    await s.send("Fetch.continueRequest", { requestId: held.requestId });
    await s.send("Fetch.disable");
    await waitUntil(() => writes[0]?.finished ? done() : pending(), { label: "actual middleware refusal reaches browser" });
    const response = await s.send("Network.getResponseBody", { requestId: writes[0].id });
    const refusal = JSON.parse(response.base64Encoded ? atob(response.body) : response.body);
    assertEquals([writes.length, writes[0].status, refusal.code], [1, 401, "credentials_refused"]);
    assertEquals(await Deno.readTextFile(`${f.vault}/${row.path}`), row.outside);
    assertEquals(await Deno.readTextFile(`${f.vault}/${row.copyPath}`), row.mine);
    await s.poll("!!document.querySelector('[data-reauthentication]')");
    await f.fill("#identity-login-name", f.login); await f.fill("#identity-login-password", "incorrect-password");
    await s.button("Continue", "[data-reauthentication]");
    await s.poll("document.body.textContent.includes('Login Failed')");
    assertEquals(writes.length, 1);
    assertEquals(await s.evaluate("document.querySelector('#conflict-merge')?.value"), text);
    await signIn(f, f.login, password);
    await waitUntil(() => writes.length === 2 && writes[1].finished ? done() : pending(), { label: "single automatic conflict retry finishes" });
    assertEquals(writes.map(write => write.status), [401, 200]);
    assertEquals(writes[1].raw, writes[0].raw);
    assertEquals(await Deno.readTextFile(`${f.vault}/${row.path}`), text);
    assert(await Deno.stat(`${f.vault}/${row.copyPath}`).then(() => false, error => { if (error instanceof Deno.errors.NotFound) return true; throw error; }));
    assertEquals((await f.api(`conflicts/${row.id}`)).body.state, "resolved");
    assertEquals((await f.api(`notes/${row.path.slice(0, -3)}`)).body.content, text);
    await s.poll("document.querySelector('.conflicts-page')?.textContent.includes('0 unresolved')");
    assertEquals(writes.length, 2);
    return { name: "conflict-real-credentials-refused", passed: true, origin, realRefusal: refusal.code, exactPayloadRetry: true, rejectedLoginDidNotReplay: true, diskAndReader: true };
  } finally { stop(); await s.send("Fetch.disable"); }
}
