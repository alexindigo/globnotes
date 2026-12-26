// SPDX-License-Identifier: LGPL-3.0-only

// The rich editor's toolbar highlights what is at a clicked cursor, in light
// and dark, and Remove link works from a cursor and reaches the file.
import { runCase } from "./legacy-fixture.mjs";
import { assert } from "./test-outcomes.mjs";
import { done, pending, waitUntil } from "../../../tests/helpers/wait.ts";

const NOTE = `# Title

plain **bold** *italic* ~~strike~~ \`code\` [linked words](http://old.test/)

> quote

- bullet
  1. nested number

1. number
   - nested bullet

- [ ] task
`;
const editor = ".milkdown-frame .ProseMirror";
// [what to click, the buttons lit there]
const PLACES = [
  ["h1", ["Heading 1"]],
  ["strong", ["Bold"]],
  ["em", ["Italic"]],
  ["del", ["Strikethrough"]],
  ["p code", ["Inline code"]],
  ["a", ["Link"]],
  ["blockquote p", ["Quote"]],
  ["> ul > li > p", ["Bullet list"]],
  ["ul ol p", ["Ordered list"]],
  ["> ol > li > p", ["Ordered list"]],
  ["ol ul p", ["Bullet list"]],
  ["li[data-checked] p", ["Bullet list"]],
];
const lit = `[...document.querySelectorAll(".toolbar-btn.active")].map((el) => el.title).sort()`;

export async function richToolbar(f) {
  const path = "toolbar", file = `${f.vault}/${path}.md`;
  await Deno.writeTextFile(file, NOTE);
  const seen = [];
  for (const theme of ["light", "dark"]) {
    await f.page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    await f.page.goto(`${f.baseUrl}/${path}#edit`);
    await f.page.poll(`document.querySelectorAll("${editor} li").length === 5 && document.body.classList.contains("dark") === ${theme === "dark"}`);
    for (const [selector, buttons] of PLACES) {
      await f.page.click(`${editor} ${selector}`);
      await f.page.poll(`JSON.stringify(${lit}) === ${JSON.stringify(JSON.stringify(buttons))}`);
      seen.push([theme, selector]);
      if (["em", "ul ol p"].includes(selector)) {
        await f.page.screenshot(`${f.directory}/toolbar-${theme}-${selector === "em" ? "italic" : "nested-number"}.png`);
      }
    }
  }
  assert(seen.length === 2 * PLACES.length, "Not every place was checked");

  await f.page.click(`${editor} a`);
  await f.page.click('.toolbar-btn[title="Link"]');
  await f.page.click('.toolbar-btn[title="Remove link"]');
  await f.page.poll(`!document.querySelector("${editor} a")`);
  await f.page.button("Save", ".content-column");
  const saved = await waitUntil(async () => {
    const content = await Deno.readTextFile(file);
    return content.includes("](") ? pending({ content }) : done(content);
  }, { label: "note saved without the link", intervalMs: 50 });
  assert(saved.includes("`code` linked words\n"), `Remove link changed the text: ${saved}`);
  return { seen, saved };
}

if (import.meta.main) await runCase("rich-toolbar-native", richToolbar);
