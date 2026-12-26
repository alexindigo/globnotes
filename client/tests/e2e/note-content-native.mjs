// SPDX-License-Identifier: LGPL-3.0-only

// Lists, checkboxes, quotes, tables and inline marks look like what they are,
// and the same, in the reading view, the preview and the rich editor.
import { assertEquals } from "@std/assert";
import { runCase } from "./legacy-fixture.mjs";
import { PALETTES } from "./legacy-native-cases.mjs";
import { assert } from "./test-outcomes.mjs";

const NOTE = `start

- bullet one
  - bullet two
    - bullet three
- bullet last

between

7. seven
8. eight
   - mixed bullet
     1. mixed number

between

98. two digits
99. still two
100. hundred

between

998. before
999. nearly
1000. thousand

between

2024. year

between

888888888. longest

between

${Array.from({ length: 10 }, (_, index) => `1. item ${index + 1}`).join("\n")}

between

- loose one

- loose two

  loose more

between

- [ ] open task
- [x] done task
  - [ ] nested task

> quote text
>
> - quoted bullet
>
> > nested quote

| head | a column | another column | the last column |
| --- | --- | --- | --- |
| left | words | more words | even more words |

---

inline \`code\` and ~~gone~~
`;
const VIEW = ".toast-viewer", PREVIEW = ".preview-buffer", EDITOR = ".milkdown-frame .ProseMirror";

/** Everything measured on one surface, positions relative to its first line. */
function measureContent(selector) {
  const root = document.querySelector(selector);
  const round = value => Math.round(value * 10) / 10;
  const textBox = element => {
    const range = document.createRange();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) if (walker.currentNode.data.trim()) break;
    range.selectNodeContents(walker.currentNode);
    return range.getBoundingClientRect();
  };
  const paragraph = text => [...root.querySelectorAll("p")].find(el => el.textContent.trim().replace(/^\[[ x]\] /, "") === text);
  const origin = textBox(paragraph("start")).left;
  const left = element => round(textBox(element).left - origin);
  const css = (element, pseudo) => getComputedStyle(element, pseudo);
  const variable = name => `rgb(${css(document.documentElement).getPropertyValue(`--theme-${name}`).trim().split(/\s+/).join(", ")})`;
  const role = color => ["text", "text-muted", "text-very-muted", "control-border", "border", "brand", "background-elevated"]
    .filter(name => variable(name) === color);
  const item = text => {
    const element = paragraph(text).closest("li"), style = css(element);
    return { type: style.listStyleType, position: style.listStylePosition, left: left(element),
      marker: role(css(element, "::marker").color).includes("text-muted") };
  };
  // The reading view has a real, disabled checkbox; the editor draws the same
  // box, since the state lives in its document.
  const task = text => {
    const element = paragraph(text).closest("li"), input = paragraph(text).querySelector("input[type=checkbox]");
    const style = input ? css(input) : css(element, "::before"), line = textBox(element);
    const box = input ? input.getBoundingClientRect() : (() => {
      const frame = element.getBoundingClientRect(), width = parseFloat(style.width), height = parseFloat(style.height);
      return { left: frame.left + parseFloat(style.left), top: frame.top + parseFloat(style.top), width, height };
    })();
    return { type: css(element).listStyleType, left: left(element), drawn: style.content !== "none" && style.display !== "none",
      width: round(box.width), gap: round(line.left - box.left - box.width),
      offCentre: Math.abs(box.top + box.height / 2 - line.top - line.height / 2) <= 1 ? 0 : box.top - line.top,
      color: role(style.backgroundColor), masked: style.maskImage !== "none" };
  };
  const quote = text => {
    const words = paragraph(text), element = words.closest("blockquote"), style = css(element);
    const frame = element.getBoundingClientRect();
    return { bar: [style.borderLeftWidth, style.borderLeftStyle, role(style.borderLeftColor).includes("control-border")],
      barLeft: round(frame.left - origin), textLeft: left(words), muted: role(css(words).color).includes("text-muted") };
  };
  const cell = name => {
    const style = css(root.querySelector(name));
    return { border: [style.borderTopWidth, style.borderTopStyle, role(style.borderTopColor).includes("border")],
      padding: [style.paddingLeft, style.paddingRight], weight: style.fontWeight };
  };
  // How much of a number the scrolling boxes around the note cut off.
  const clipped = (number, text) => {
    const words = paragraph(text), style = css(words), pen = document.createElement("canvas").getContext("2d");
    pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    let edge = 0, scrolled = 0;
    for (let box = words; box; box = box.parentElement) {
      scrolled += box.scrollLeft;
      if (css(box).overflowX !== "visible") edge = Math.max(edge, box.getBoundingClientRect().left - scrolled);
    }
    return round(Math.max(0, pen.measureText(`${number}. `).width - (textBox(words).left - edge)));
  };
  const [first, second] = ["loose two", "loose more"].map(text => paragraph(text).getBoundingClientRect());
  const code = css(root.querySelector("p code")), gone = root.querySelector("s, del"), rule = css(root.querySelector("hr"));
  return {
    items: Object.fromEntries(["bullet one", "bullet two", "bullet three", "bullet last", "seven", "eight",
      "mixed bullet", "mixed number", "hundred", "item 10", "thousand", "year", "longest", "loose one", "loose two", "quoted bullet"].map(text => [text, item(text)])),
    start: root.querySelector("ol").start,
    clipped: [clipped(8, "eight"), clipped(100, "hundred"), clipped(10, "item 10"),
      clipped(1000, "thousand"), clipped(2024, "year"), clipped(888888888, "longest")],
    looseGap: round(second.top - first.bottom),
    tasks: Object.fromEntries(["open task", "done task", "nested task"].map(text => [text, task(text)])),
    quotes: Object.fromEntries(["quote text", "nested quote"].map(text => [text, quote(text)])),
    cells: { th: cell("th"), td: cell("td") },
    rule: [rule.borderTopWidth, rule.borderTopStyle, role(rule.borderTopColor).includes("border")],
    code: [code.paddingLeft, code.paddingTop, code.borderRadius],
    gone: [css(gone).textDecorationLine, role(css(gone).color).includes("text-muted")],
  };
}

const bullet = left => ({ type: "disc", position: "outside", left, marker: true });
const number = left => ({ ...bullet(left), type: "decimal" });
const box = (left, color) => ({ type: "none", left, drawn: true, width: 18, gap: 6, offCentre: 0, color: [color], masked: true });
const EXPECTED = {
  items: {
    "bullet one": bullet(24), "bullet two": bullet(48), "bullet three": bullet(72), "bullet last": bullet(24),
    seven: number(24), eight: number(24), "mixed bullet": bullet(48), "mixed number": number(72),
    hundred: number(36), "item 10": number(36), thousand: number(52.2), year: number(52.2), longest: number(102.4),
    "loose one": bullet(24), "loose two": bullet(24), "quoted bullet": bullet(44),
  },
  start: 7,
  clipped: [0, 0, 0, 0, 0, 0],
  looseGap: 16,
  tasks: { "open task": box(24, "control-border"), "done task": box(24, "brand"), "nested task": box(48, "control-border") },
  quotes: {
    "quote text": { bar: ["4px", "solid", true], barLeft: 0, textLeft: 20, muted: true },
    "nested quote": { bar: ["4px", "solid", true], barLeft: 20, textLeft: 40, muted: true },
  },
  cells: {
    th: { border: ["1px", "solid", true], padding: ["12px", "14px"], weight: "400" },
    td: { border: ["1px", "solid", true], padding: ["12px", "14px"], weight: "400" },
  },
  rule: ["1px", "solid", true],
  code: ["3px", "2px", "2px"],
  gone: ["line-through", true],
};

/** Contrast of each marker, bar and box with the page behind it. */
function measureContrast(selector) {
  const root = document.querySelector(selector);
  const luminance = color => color.match(/[\d.]+/g).slice(0, 3).map(Number).map(value => value / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const page = luminance(getComputedStyle(document.body).backgroundColor);
  const contrast = color => {
    const ink = luminance(color);
    return (Math.max(ink, page) + 0.05) / (Math.min(ink, page) + 0.05);
  };
  return {
    marker: contrast(getComputedStyle(root.querySelector("li"), "::marker").color),
    bar: contrast(getComputedStyle(root.querySelector("blockquote")).borderLeftColor),
    box: contrast(getComputedStyle(root.querySelector("input:not(:checked)")).backgroundColor),
  };
}

/** The toolbar and a menu list, which share the page with a note. */
function measureChrome() {
  const bar = document.querySelector(".wysiwyg-toolbar"), style = getComputedStyle(bar);
  const menu = document.querySelector("[data-modal-top=true] ul");
  const list = menu && getComputedStyle(menu), row = menu && getComputedStyle(menu.querySelector("li"));
  return {
    insideNote: !!bar.closest(".toastui-editor-contents"),
    toolbar: [style.fontFamily, style.fontSize, style.lineHeight],
    buttons: [...bar.querySelectorAll(".toolbar-btn")].map(el => [el.getBoundingClientRect().height, getComputedStyle(el).fontSize, getComputedStyle(el).lineHeight]),
    menu: menu && [list.listStyleType, list.paddingLeft, list.marginBottom, row.listStyleType, getComputedStyle(menu.querySelector("li"), "::before").content],
  };
}

const call = (fn, ...args) => `(${fn.toString()})(${args.map(arg => JSON.stringify(arg)).join(",")})`;
const ready = root => `!!document.querySelector(${JSON.stringify(root)})?.querySelector("table") && document.fonts.status === "loaded"`;
// What sticks out of the note, and whether the box it scrolls in goes sideways.
const overflow = root => `(() => {
  const root = document.querySelector(${JSON.stringify(root)}), edge = root.getBoundingClientRect().right;
  let box = root;
  while (getComputedStyle(box).overflowX === "visible") box = box.parentElement;
  return { sideways: box.scrollWidth - box.clientWidth, past: [...root.querySelectorAll("li, blockquote, p:not(td p, th p), table")]
    .filter((el) => el.getBoundingClientRect().right > edge + 0.5).map((el) => el.textContent.trim()) };
})()`;

// As it was before notes had these styles.
const CHROME = {
  insideNote: false,
  toolbar: ["Poppins, sans-serif", "16px", "24px"],
  buttons: Array(12).fill([26, "11.52px", "17.28px"]),
  menu: ["none", "0px", "0px", "none", "none"],
};

export async function noteContent(f) {
  const path = "content", file = `${f.vault}/${path}.md`, results = {};
  await Deno.writeTextFile(file, NOTE);
  for (const [device, width, height] of [["desktop", 1280, 900], ["phone", 360, 780]]) {
    await f.page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    for (const [name, root] of [["view", VIEW], ["editor", EDITOR], ["preview", PREVIEW]]) {
      if (name === "preview") await f.page.button("Preview", ".content-column");
      else await f.page.goto(`${f.baseUrl}/${path}${name === "editor" ? "#edit" : ""}`);
      await f.page.poll(ready(root));
      const measured = await f.page.evaluate(call(measureContent, root));
      assertEquals(measured, EXPECTED, `${name} on a ${device}`);
      assertEquals(await f.page.evaluate(overflow(root)), { sideways: 0, past: [] }, `${name} on a ${device} stays inside its column`);
      results[`${name}-${device}`] = measured;
    }
  }
  assert(await Deno.readTextFile(file) === NOTE, "Showing a note changed its text");

  await f.page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await f.page.goto(`${f.baseUrl}/${path}`);
  await f.page.poll(ready(VIEW));
  const states = `[...document.querySelectorAll("${VIEW} li input")].map((el) => [el.disabled, el.checked])`;
  assertEquals(await f.page.evaluate(states), [[true, false], [true, true], [true, false]]);
  results.themes = {};
  for (const [id] of PALETTES) {
    await f.page.evaluate(`localStorage.setItem("globnotes-theme", ${JSON.stringify(id)}); true`);
    await f.page.reload();
    await f.page.poll(ready(VIEW));
    const contrast = await f.page.evaluate(call(measureContrast, VIEW));
    assert(contrast.marker >= 4.5 && contrast.bar >= 3 && contrast.box >= 3, `${id}: too faint ${JSON.stringify(contrast)}`);
    results.themes[id] = contrast;
  }

  await f.page.goto(`${f.baseUrl}/${path}#edit`);
  await f.page.poll(ready(EDITOR));
  // Without this ProseMirror loses spaces while typing.
  assertEquals(await f.page.evaluate(`getComputedStyle(document.querySelector("${EDITOR}")).whiteSpaceCollapse`), "preserve");
  await f.page.key("p", { code: "KeyP", modifiers: 2, windowsVirtualKeyCode: 80 });
  await f.page.poll(`!!document.querySelector('[data-modal-top=true] ul li')`);
  results.chrome = await f.page.evaluate(call(measureChrome));
  assertEquals(results.chrome, CHROME);
  return results;
}

if (import.meta.main) await runCase("note-content-native", noteContent);
