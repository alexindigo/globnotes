// WS4 (issue #5 quirk 3): Ctrl+F in source mode opens the in-editor find
// panel (CM6 searches the whole doc, not the viewport DOM); WYSIWYG and
// preview keep native browser find. Esc closes the panel before exiting.
// Issue #211: with a Mac keyboard, form fields get every typed letter and the
// Cmd shortcuts work. Chromium only reports the Mac platform here.
// A custom editor shortcut with the Cmd or Windows/Super key, and one with
// "+", work with their own keys and no others, in both editors.
// With a Mac keyboard, a custom Option shortcut leaves what Option types, and
// an arrow key and an Option character recorded in Settings run.
// Typora's Ctrl+Shift+K makes a code block; CodeMirror's own deletes the line.
import { bootServer } from "../../../tests/helpers/boot.ts";
import { applicationServer } from "./http-origin.mjs";
import { nativeAccountScenario, nativeFixtureInput } from "./config-fixture.mjs";
import { connect, launchBrowser, stopBrowser } from "./cdp.mjs";
import { assert } from "./test-outcomes.mjs";
import { finalizeNativeCase } from "./native-case-finalization.mjs";

const CDP_PORT = Number(process.env.CDP_PORT || 9461);
const vault = await Deno.makeTempDir({ prefix: "ctrlf-vault-" });
const artifacts = Deno.env.get("GLOBNOTES_E2E_ARTIFACTS") ?? await Deno.makeTempDir({ prefix: "ctrlf-artifacts-" });
const observations = [], requests = new Map();
const started = performance.now();
// A login name is not case-sensitive; the password must arrive as typed.
const letters = "abcdefghijklmnoPqrs";
let page, failure, initialViewerMs;
const filler = Array.from(
  { length: 200 },
  (_, i) => `Filler paragraph number ${i + 1} with ordinary words.`,
).join("\n\n");
await Deno.writeTextFile(
  `${vault}/long.md`,
  `# Long note\n\n${filler}\n\nThe marker is ZZZFINDME at the very bottom.\n`,
);

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) console.log(`ok: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${detail ? " — " + detail : ""}`);
  }
}

const server = await bootServer({
  GLOBNOTES_GLOBNOTES_PATH: vault,
  ...await nativeFixtureInput(nativeAccountScenario({
    account: { login: letters.toLowerCase(), password: letters },
    everybody: "edit",
  })),
  GLOBNOTES__SERVER_PATHPREFIX: "",
}, applicationServer());
const browser = await launchBrowser({ port: CDP_PORT });
try {
  page = await connect({ port: CDP_PORT, binding: browser });
  page.onEvent(event => {
    const data = event.params, at = performance.now() - started;
    if (event.method === "Network.requestWillBeSent") {
      const row = { at, url: data.request.url, type: data.type };
      requests.set(data.requestId, row); observations.push({ event: event.method, ...row });
    } else if (event.method === "Network.responseReceived") {
      const row = requests.get(data.requestId);
      if (row) { row.status = data.response.status; row.responseAt = at; }
    } else if (["Network.loadingFinished", "Network.loadingFailed"].includes(event.method)) {
      const row = requests.get(data.requestId);
      if (row) { row.finishedAt = at; row.failure = data.errorText; }
    } else if (["Page.frameNavigated", "Page.navigatedWithinDocument"].includes(event.method)) observations.push({ at, event: event.method, data });
  });
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
  });

  async function ctrlF() {
    await page.send("Input.dispatchKeyEvent", {
      type: "keyDown", key: "f", code: "KeyF", modifiers: 2,
      windowsVirtualKeyCode: 70,
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp", key: "f", code: "KeyF", modifiers: 2,
      windowsVirtualKeyCode: 70,
    });
  }
  // Presses Ctrl+F and tells whether the page kept it from the browser.
  async function ctrlFPrevented() {
    await page.evaluate(`window.__findPrevented = null`);
    await ctrlF();
    await page.poll(`window.__findPrevented !== null`);
    return await page.evaluate(`window.__findPrevented`);
  }
  const panelOpen =
    `document.querySelector(".cm-panel.cm-search") !== null`;

  // -- Source mode: panel opens, off-screen match found + revealed ---------
  await page.goto(`${server.baseUrl}/long`);
  const viewerStarted = performance.now();
  await page.poll(`document.querySelector(".rendered-markdown") !== null`);
  initialViewerMs = performance.now() - viewerStarted;
  // On the window, so it runs after the editors' and the page's own handlers.
  await page.evaluate(`window.addEventListener("keydown", (event) => {
    if (event.key === "f") window.__findPrevented = event.defaultPrevented;
  })`);
  await Deno.writeTextFile(`${artifacts}/initial-viewer.json`, JSON.stringify({ initialViewerMs, observations, requests: [...requests.values()] }, null, 2));
  await page.clickText("Edit");
  await page.poll(`document.querySelector(".cm-host") !== null`);
  // Focus the editor so its keymap sees the key.
  await page.evaluate(`document.querySelector(".cm-content").focus()`);
  check("source mode takes Ctrl+F from the browser", await ctrlFPrevented());
  await page.poll(panelOpen);
  check("Ctrl+F opens the find panel in source mode", true);

  await page.evaluate(`(() => {
    const input = document.querySelector(".cm-panel.cm-search input");
    input.focus();
  })()`);
  await page.send("Input.insertText", { text: "ZZZFINDME" });
  // CM6's panel commits the query on `change` (not per keystroke); Enter
  // then jumps to the first match like a user's would.
  await page.evaluate(`(() => {
    const input = document.querySelector(".cm-panel.cm-search input");
    input.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await page.waitForTimeout(300);
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13,
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13,
  });
  await page.waitForTimeout(600);
  // Proof: the scroller moved AND the match renders inside the viewport
  // (CM6 only DOM-renders the visible region, so presence == in view).
   const revealed = await page.read('.cm-scroller', `(() => {
    const scroller = document.querySelector(".cm-scroller");
    const sr = scroller.getBoundingClientRect();
    const hit = [...document.querySelectorAll(".cm-content *")]
      .filter((el) => el.childElementCount === 0)
      .find((el) => {
        if (!el.textContent.includes("ZZZFINDME")) return false;
        const r = el.getBoundingClientRect();
        return r.top >= sr.top && r.bottom <= sr.bottom;
      });
    return { scrollTop: scroller.scrollTop, inView: !!hit };
  })()`);
  check(
    "off-screen match is found and scrolled into view",
    revealed.scrollTop > 0 && revealed.inView,
    JSON.stringify(revealed),
  );

  // Esc closes the panel first (never exits edit while it's open).
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27,
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27,
  });
  await page.waitForTimeout(300);
  const panelClosed = await page.evaluate(
    `document.querySelector(".cm-panel.cm-search") === null`,
  );
  const stillEditing = await page.evaluate(
    `document.querySelector(".cm-host") !== null`,
  );
  check("Esc closes the panel without exiting edit", panelClosed && stillEditing);

  // -- WYSIWYG: no CM panel -------------------------------------------------
  await page.clickText("WYSIWYG");
  await page.poll(`document.querySelector(".ProseMirror") !== null`);
  await page.evaluate(`document.querySelector(".ProseMirror").focus()`);
  check("WYSIWYG leaves Ctrl+F to the browser", !await ctrlFPrevented());
  await page.waitForTimeout(400);
  const noPanelWysiwyg = await page.evaluate(
    `document.querySelector(".cm-panel.cm-search") === null`,
  );
  check("WYSIWYG keeps native find (no CM panel)", noPanelWysiwyg);

  // -- Preview: no CM panel --------------------------------------------------
  await page.clickText("Preview");
  await page.poll(`document.querySelector(".preview-buffer") !== null`);
  check("preview leaves Ctrl+F to the browser", !await ctrlFPrevented());
  await page.waitForTimeout(400);
  const noPanelPreview = await page.evaluate(
    `document.querySelector(".cm-panel.cm-search") === null`,
  );
  check("preview keeps native find (no CM panel)", noPanelPreview);

  // -- Custom shortcuts with the Windows/Super or Cmd key, and with "+" ----
  const CTRL = 2, META = 4, SHIFT = 8;
  const keyJ = { key: "j", code: "KeyJ", windowsVirtualKeyCode: 74 };
  const plus = { key: "+", code: "Equal", windowsVirtualKeyCode: 187 };
  const minus = { key: "-", code: "Minus", windowsVirtualKeyCode: 189 };
  /** Bold on a custom shortcut: another key does nothing, its own toggles. */
  async function checkBold(platform, shortcut, own, other) {
    const binding = { "editor:toggle-bold": { mac: shortcut, other: shortcut } };
    await page.evaluate(`localStorage.setItem("globnotes-keybindings", "custom");
      localStorage.setItem("globnotes-keybindings-custom", ${JSON.stringify(JSON.stringify(binding))});`);
    for (const [mode, text, bold] of [
      ["source", ".cm-content", `document.querySelector(".cm-content").textContent === "**word**"`],
      ["edit", ".ProseMirror p", `document.querySelector(".ProseMirror strong")?.textContent === "word"`],
    ]) {
      const note = `bold-${platform}-${own.code}-${mode}`;
      await Deno.writeTextFile(`${vault}/${note}.md`, "word");
      await page.goto(`${server.baseUrl}/${note}#${mode}`);
      await page.poll(`document.querySelector("${text}")?.textContent === "word"`);
      await page.click(text);
      const press = async ({ key, ...at }) => {
        await page.key("a", { modifiers: platform === "Mac" ? META : CTRL, code: "KeyA", windowsVirtualKeyCode: 65 });
        await page.key(key, at);
      };
      await press(other);
      const otherWorks = await page.evaluate(bold);
      await press(own);
      const ownWorks = await page.evaluate(bold);
      check(
        `${platform}, #${mode}: Bold on ${shortcut} answers to its own keys only`,
        ownWorks && !otherWorks,
        JSON.stringify({ ownWorks, otherWorks }),
      );
      // Toggled back, so that leaving the note asks nothing.
      if (ownWorks) await press(otherWorks ? other : own);
    }
    await page.evaluate(`localStorage.removeItem("globnotes-keybindings");
      localStorage.removeItem("globnotes-keybindings-custom");`);
  }
  await checkBold("Linux", "Cmd+J", { ...keyJ, modifiers: META }, { ...keyJ, modifiers: CTRL });
  await checkBold("Linux", "Ctrl+Shift++", { ...plus, modifiers: CTRL | SHIFT }, { ...minus, modifiers: CTRL });

  // -- Typora keymap: Ctrl+Shift+K in the source editor --------------------
  await page.evaluate(`localStorage.setItem("globnotes-keybindings", "typora")`);
  await Deno.writeTextFile(`${vault}/code-block.md`, "one\ntwo\nthree");
  await page.goto(`${server.baseUrl}/code-block#source`);
  const sourceLines = `[...document.querySelectorAll(".cm-content .cm-line")].map((line) => line.textContent)`;
  await page.poll(`${sourceLines}.length === 3`);
  await page.click(".cm-line:nth-child(2)");
  await page.key("Home", { windowsVirtualKeyCode: 36 });
  await page.key("End", { modifiers: SHIFT, windowsVirtualKeyCode: 35 });
  await page.key("K", { modifiers: CTRL | SHIFT, code: "KeyK", windowsVirtualKeyCode: 75 });
  const fenced = await page.evaluate(sourceLines);
  check(
    "Typora's Ctrl+Shift+K makes a code block of the line and loses none",
    JSON.stringify(fenced) === JSON.stringify(["one", "```", "two", "```", "three"]),
    JSON.stringify(fenced),
  );
  await page.evaluate(`localStorage.removeItem("globnotes-keybindings")`);

  // -- Mac keyboard: typing in form fields, then the Cmd shortcuts ----------
  await page.close();
  page = await connect({ port: CDP_PORT, binding: browser });
  await page.send("Emulation.setUserAgentOverride", {
    userAgent: await page.evaluate("navigator.userAgent"),
    platform: "MacIntel",
  });
  const fields = ["#identity-login-name", "#identity-login-password"];
  await page.goto(`${server.baseUrl}/_/login`);
  await page.poll(
    `navigator.platform === "MacIntel" && !!document.querySelector("${fields[0]}")`,
  );
  const keyOf = (letter) => ({
    code: `Key${letter.toUpperCase()}`,
    windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0),
  });
  for (const field of fields) {
    await page.click(field);
    for (const letter of letters) {
      const key = {
        key: letter,
        modifiers: letter === letter.toUpperCase() ? 8 : 0,
        ...keyOf(letter),
      };
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", text: letter, ...key });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
    }
  }
  const values = await page.read(
    fields,
    `${JSON.stringify(fields)}.map((id) => document.querySelector(id).value)`,
  );
  check(
    "the login name and password fields get every letter typed on a Mac",
    JSON.stringify(values) === JSON.stringify([letters, letters]),
    JSON.stringify(values),
  );
  await page.clickText("Continue");
  await page.poll(`!document.querySelector("${fields[0]}")`);
  check("the typed password signs in", true);
  const cmd = (letter) => page.key(letter, { modifiers: 4, ...keyOf(letter) });
  const editor = ".cm-content[contenteditable=true], .ProseMirror[contenteditable=true]";
  await page.goto(`${server.baseUrl}/long`);
  await page.poll(`document.querySelector(".rendered-markdown") !== null`);
  await cmd("e");
  await page.poll(`document.querySelector("${editor}") !== null`);
  await page.click(editor);
  await cmd("e");
  await page.poll(
    `document.querySelector("${editor}") === null && document.querySelector(".rendered-markdown") !== null`,
  );
  check("Cmd+E opens the editor and closes it from inside", true);
  await cmd("o");
  await page.poll(`document.querySelector("ul.switcher-results") !== null`);
  check("Cmd+O opens the quick switcher", true);
  await checkBold("Mac", "Cmd+J", { ...keyJ, modifiers: META }, { ...keyJ, modifiers: CTRL });

  // -- Mac keyboard: Option+L types "@" on a German layout ------------------
  const optionL = async () => {
    const key = { key: "@", modifiers: 1, ...keyOf("l") };
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", text: "@", ...key });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  };
  const settingsOpen = `document.querySelector("#settings-modal-title") !== null`;
  await page.evaluate(`localStorage.setItem("globnotes-keybindings", "custom");
    localStorage.setItem("globnotes-keybindings-custom", ${JSON.stringify(JSON.stringify({ "app:open-settings": { mac: "Alt+L", other: "Alt+L" } }))});`);
  for (const [mode, text] of [["source", ".cm-content"], ["edit", ".ProseMirror p"]]) {
    // A note for each mode, so that the page loads anew: on the same note the
    // editor's own update of the fragment can come after the navigation.
    await Deno.writeTextFile(`${vault}/option-${mode}.md`, "word");
    await page.goto(`${server.baseUrl}/option-${mode}#${mode}`);
    await page.poll(`document.querySelector("${text}")?.textContent === "word"`);
    await page.click(text);
    await page.key("End", { windowsVirtualKeyCode: 35 });
    await optionL();
    const result = await page.evaluate(`({ text: document.querySelector("${text}").textContent, settings: ${settingsOpen} })`);
    check(
      `Mac, #${mode}: Option+L types "@" although it is a shortcut`,
      JSON.stringify(result) === JSON.stringify({ text: "word@", settings: false }),
      JSON.stringify(result),
    );
    // Undone, so that leaving the note asks nothing.
    await page.key("Backspace", { windowsVirtualKeyCode: 8 });
  }
  await page.goto(`${server.baseUrl}/long`);
  await page.poll(`document.querySelector(".rendered-markdown") !== null`);
  await optionL();
  await page.poll(settingsOpen);
  check("Mac: the same Option+L opens Settings outside text input", true);

  // -- Mac keyboard: shortcuts recorded in Settings ------------------------
  const arrow = async () => await page.key("ArrowUp", { modifiers: CTRL, windowsVirtualKeyCode: 38 });
  const switcherOpen = `document.querySelector("ul.switcher-results") !== null`;
  await page.clickText("Keybindings");
  for (const [action, press, shown] of [
    ["app:open-switcher", optionL, "Alt+@"],
    ["app:go-home", arrow, "Ctrl+ArrowUp"],
  ]) {
    const button = `[data-command-binding="${action}"] button`;
    await page.poll(`document.querySelector('${button}') !== null`);
    await page.click(button);
    await page.poll(`document.querySelector('${button}').textContent.includes("Press a key")`);
    await press();
    await page.poll(`document.querySelector('${button}').textContent.trim() === "${shown}"`);
  }
  check("Mac: Settings records Option+L and Ctrl+ArrowUp", true);
  // Another new note: the last one can still have the draft with the "@".
  await Deno.writeTextFile(`${vault}/option-recorded.md`, "word");
  await page.goto(`${server.baseUrl}/option-recorded#source`);
  await page.poll(`document.querySelector(".cm-content")?.textContent === "word"`);
  await page.click(".cm-content");
  await page.key("End", { windowsVirtualKeyCode: 35 });
  await optionL();
  const typed = await page.evaluate(`({ text: document.querySelector(".cm-content").textContent, switcher: ${switcherOpen} })`);
  check(
    "Mac: the recorded Option+L types in the editor",
    JSON.stringify(typed) === JSON.stringify({ text: "word@", switcher: false }),
    JSON.stringify(typed),
  );
  await page.key("Backspace", { windowsVirtualKeyCode: 8 });
  await page.goto(`${server.baseUrl}/long`);
  await page.poll(`document.querySelector(".rendered-markdown") !== null`);
  await optionL();
  await page.poll(switcherOpen);
  check("Mac: the recorded Option+L opens the switcher outside text input", true);
  await page.goto(`${server.baseUrl}/long`);
  await page.poll(`document.querySelector(".rendered-markdown") !== null`);
  await arrow();
  await page.poll(`location.pathname === "/"`);
  check("Mac: the recorded Ctrl+ArrowUp goes home", true);

  if (failures > 0) {
    console.log(`CTRLF: ${failures} failure(s)`);
  }
  assert(failures === 0, `CTRLF: ${failures} failure(s)`);
  console.log("CTRLF OK");
} catch (error) {
  failure = error;
  throw error;
} finally {
  await finalizeNativeCase({
    error: failure,
    report: async () => {
      if (failure && page) {
        const snapshot = await page.evaluate("({url:location.href,ready:document.readyState,body:document.body?.innerText,viewer:document.querySelector('.toast-viewer')?.outerHTML,editors:[...document.querySelectorAll('.cm-content,.ProseMirror')].map(el=>el.textContent),resources:performance.getEntriesByType('resource').map(row=>({name:row.name,startTime:row.startTime,duration:row.duration}))})").catch(captureError => ({ captureError: String(captureError) }));
        await Deno.writeTextFile(`${artifacts}/failure.json`, JSON.stringify({ error: String(failure), initialViewerMs, elapsedMs: performance.now() - started, snapshot, pageErrors: page.pageErrors, events: page.events, observations, requests: [...requests.values()], server: server.logs() }, null, 2));
        await page.screenshot(`${artifacts}/failure.png`).catch(captureError => console.error("Failure screenshot:", String(captureError)));
      }
      await Deno.writeTextFile(`${artifacts}/observations.json`, JSON.stringify({ failed: !!failure, initialViewerMs, elapsedMs: performance.now() - started, observations, requests: [...requests.values()], pageErrors: page?.pageErrors, events: page?.events }, null, 2));
    },
    cleanup: [() => stopBrowser(browser), () => server.close()],
  });
  console.log("Retained find fixture", vault);
}
