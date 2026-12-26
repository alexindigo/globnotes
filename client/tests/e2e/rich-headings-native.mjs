// SPDX-License-Identifier: LGPL-3.0-only

// Headings made in the rich editor, by button and by shortcut, reach the file
// and are still headings after a reload.
import { runCase } from "./legacy-fixture.mjs";
import { assert } from "./test-outcomes.mjs";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";

// The page has taken the server's answer: leaving asks nothing.
const clean = `(() => {
  const save = [...document.querySelectorAll(".content-column button")].find((el) => el.textContent.trim() === "Save");
  return save?.getAttribute("aria-busy") === "false" && !save.querySelector(".text-theme-brand,.animate-spin");
})()`;
const byButton = (f, level) => f.page.click(`.toolbar-btn[title="Heading ${level}"]`);
const byShortcut = (f, level) =>
  f.page.key(String(level), { modifiers: 3, code: `Digit${level}`, windowsVirtualKeyCode: 48 + level });

export async function richHeadings(f) {
  const results = [];
  for (const [how, press] of [["button", byButton], ["shortcut", byShortcut]]) {
    for (const level of [1, 2]) {
      for (const [from, line] of [["paragraph", "target words"], ["heading", "### target words"]]) {
        const path = `heading-${how}-${level}-${from}`, file = `${f.vault}/${path}.md`;
        await Deno.writeTextFile(file, `first\n\n${line}\n\nlast\n`);
        await f.page.goto(`${f.baseUrl}/${path}#edit`);
        const target = `.milkdown-frame .ProseMirror > ${from === "heading" ? "h3" : "p:nth-of-type(2)"}`;
        await f.page.poll(`document.querySelector(${JSON.stringify(target)})?.textContent === "target words"`);
        await f.page.click(target);
        await press(f, level);
        await f.page.poll(`document.querySelector(".milkdown-frame .ProseMirror > h${level}")?.textContent === "target words"`);
        await f.page.button("Save", ".content-column");
        const expected = `first\n\n${"#".repeat(level)} target words\n\nlast\n`;
        await waitUntil(async () => {
          const saved = await Deno.readTextFile(file);
          return saved === expected ? done() : pending({ saved });
        }, { label: `${path} saved as a heading`, intervalMs: 50 });
        await f.page.poll(clean);
        await f.page.goto(`${f.baseUrl}/readme`);
        await f.page.goto(`${f.baseUrl}/${path}`);
        await f.page.poll(`document.querySelector(".toast-viewer h${level}")?.textContent.trim() === "target words"`);
        results.push(path);
      }
    }
  }
  assert(results.length === 8, "Not every heading was checked");
  return { results };
}

if (import.meta.main) await runCase("rich-headings-native", richHeadings);
