// SPDX-License-Identifier: LGPL-3.0-only

// The rich editor's list, quote and link commands with real clicks and keys:
// what they leave in the file and after a reload, one undo, and which commands
// the palette and the toolbar offer.
import { runCase } from "./legacy-fixture.mjs";
import { assert } from "./test-outcomes.mjs";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";

const editor = ".milkdown-frame .ProseMirror";
const palette = '[role="dialog"]';
// The page has taken the server's answer: leaving asks nothing.
const clean = `(() => {
  const save = [...document.querySelectorAll(".content-column button")].find((el) => el.textContent.trim() === "Save");
  return save?.getAttribute("aria-busy") === "false" && !save.querySelector(".text-theme-brand,.animate-spin");
})()`;
const html = `document.querySelector("${editor}").innerHTML`;
const button = (title) => `.toolbar-btn[title="${title}"]`;

export async function richCommands(f) {
  const { page } = f, enter = { windowsVirtualKeyCode: 13 }, escape = { windowsVirtualKeyCode: 27 };
  const file = (name) => `${f.vault}/${name}.md`;
  async function open(name, markdown, ready, mode = "edit") {
    await Deno.writeTextFile(file(name), markdown);
    await page.goto(`${f.baseUrl}/${name}#${mode}`);
    await page.poll(`!!document.querySelector(${JSON.stringify(ready)})`);
  }
  async function saved(name, expected) {
    await page.button("Save", ".content-column");
    await waitUntil(async () => {
      const content = await Deno.readTextFile(file(name));
      return content === expected ? done() : pending({ content });
    }, { label: `${name} saved`, intervalMs: 50 });
    await page.poll(clean);
  }

  // [note, before, where to click, button, what it makes, the file, the view]
  const blocks = [
    ["heading-to-item", "one\n\n## two\n", "h2", "Bullet list", "ul > li > p", "one\n\n* two\n", "ul > li"],
    ["ticks-stay", "- [ ] one\n- [x] two\n", "li p", "Ordered list", "ol > li[data-checked=true] > p", "1. [ ] one\n2. [x] two\n", "ol > li"],
    ["item-out", "1. one\n2. two\n3. three\n", "li:nth-child(2) p", "Ordered list", "ol + p + ol", "1. one\n\ntwo\n\n3. three\n", "ol[start='3']"],
    ["quote-off", "one\n\n> two\n", "blockquote p", "Quote", "p + p", "one\n\ntwo\n", "p + p"],
  ];
  for (const [name, before, target, title, made, after, view] of blocks) {
    await open(name, before, `${editor} ${target}`);
    const original = await page.evaluate(html);
    await page.click(`${editor} ${target}`);
    await page.click(button(title));
    await page.poll(`!!document.querySelector(${JSON.stringify(`${editor} > ${made}`)})`);
    const changed = await page.evaluate(html);
    await page.key("z", { modifiers: 2, code: "KeyZ", windowsVirtualKeyCode: 90 });
    await page.poll(`${html} === ${JSON.stringify(original)}`);
    await page.click(button(title));
    await page.poll(`${html} === ${JSON.stringify(changed)}`);
    await saved(name, after);
    await page.goto(`${f.baseUrl}/${name}`);
    await page.poll(`!!document.querySelector(${JSON.stringify(`.toast-viewer ${view}`)})`);
  }

  // A heading can't start an item: the button says so and does nothing.
  await open("item", "- one\n", `${editor} li p`);
  await page.click(`${editor} li p`);
  await page.poll(`document.querySelector('${button("Heading 1")}').getAttribute("aria-disabled") === "true"`);
  await page.screenshot(`${f.directory}/disabled-buttons.png`);
  const item = await page.evaluate(html);
  await page.click(button("Heading 1"));
  assert(await page.evaluate(`${html} === ${JSON.stringify(item)} && document.activeElement === document.querySelector("${editor}")`),
    "A disabled button changed the note or took the cursor");

  // The link field: Escape closes it, Enter applies it.
  await open("link", "word\n", `${editor} p`);
  await page.click(`${editor} p`);
  const selectAll = () => page.key("a", { modifiers: 2, code: "KeyA", windowsVirtualKeyCode: 65 });
  for (const [key, options, linked] of [["Escape", escape, false], ["Enter", enter, true]]) {
    await selectAll();
    await page.click(button("Link"));
    await page.poll(`document.activeElement?.classList.contains("link-input")`);
    await page.type("http://new.test/");
    await page.key(key, options);
    await page.poll(`!document.querySelector(".link-input") && document.activeElement === document.querySelector("${editor}")`);
    assert(await page.evaluate(`!!document.querySelector("${editor} a") === ${linked} && document.querySelectorAll("${editor} p").length === 1`),
      `${key} in the link field did the wrong thing`);
  }
  await saved("link", "[word](http://new.test/)\n");

  // The palette offers Find in note only where it can open.
  const offered = [];
  for (const [mode, ready] of [["edit", `${editor} p`], ["source", ".cm-content"]]) {
    await open(`find-${mode}`, "word\n", ready, mode);
    await page.click(ready);
    await page.key("p", { modifiers: 2, code: "KeyP", windowsVirtualKeyCode: 80 });
    await page.poll(`document.querySelectorAll('${palette} li').length > 0`);
    offered.push(await page.evaluate(`[...document.querySelectorAll('${palette} li')].some((row) => row.textContent.includes("Find in note"))`));
  }
  assert(JSON.stringify(offered) === "[false,true]", `Find in note offered: ${JSON.stringify(offered)}`);
  await page.type("Find in note");
  await page.key("Enter", enter);
  await page.poll(`!!document.querySelector(".cm-panel.cm-search")`);
  return { blocks: blocks.map(([name]) => name), offered };
}

if (import.meta.main) await runCase("rich-commands-native", richCommands);
