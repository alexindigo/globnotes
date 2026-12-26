// Every action of the rich editor, run in the real one with its real toolbar,
// and held to the Markdown it leaves.
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { editorViewCtx, parserCtx } from "@milkdown/core";
import { AllSelection, TextSelection } from "prosemirror-state";

import { TOPICS } from "../bus/index.js";
import { runCommand } from "../commands.js";
import WysiwygEditor from "../components/WysiwygEditor.vue";
import { wysiwygCommandMap, wysiwygToolbarActionMap } from "../wysiwygEditorActions.js";

const held = vi.hoisted(() => ({ editor: null }));
vi.mock("../api.js", async (original) => ({ ...await original(), getPlugins: async () => [] }));
// The real editor; this only lets the test reach its selection.
vi.mock("@milkdown/vue", async (original) => {
  const milkdown = await original();
  return { ...milkdown, useEditor: (factory) => {
    const editor = milkdown.useEditor(factory);
    held.editor = editor.get;
    return editor;
  } };
});

let wrapper;
afterEach(() => { wrapper?.unmount(); wrapper = null; });

const editorView = () => held.editor().action((ctx) => ctx.get(editorViewCtx));

/** Open Markdown with a word selected ("|two|"), the caret in a word ("t|wo"),
 * or a selection from one word to another ("o|ne\n\nt|wo"). */
async function open(marked, { select = true } = {}) {
  wrapper = mount(WysiwygEditor, {
    attachTo: document.body,
    props: { initialValue: marked.replaceAll("|", "") },
  });
  await vi.waitFor(() => expect(wrapper.vm.getSnapshot().ready).toBe(true));
  const view = editorView();
  if (!select) return view;
  const at = (word, offset) => {
    let found;
    view.state.doc.descendants((node, pos) => {
      if (node.isText && node.text.includes(word)) found = pos + node.text.indexOf(word) + offset;
    });
    return found;
  };
  const [, whole] = marked.match(/\|(\w+)\|/) ?? [];
  const [from, to] = whole
    ? [at(whole, 0), at(whole, whole.length)]
    : [...marked.matchAll(/(\w+)\|(\w+)/g)].map(([, start, end]) => at(start + end, start.length));
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to ?? from)));
  return view;
}
/** The document without what Markdown does not keep, such as list spacing. */
function outline(node) {
  if (node.isText) return [node.text, ...node.marks.map((mark) => [mark.type.name, mark.attrs.href]).sort()];
  const { level, checked, order, language, src } = node.attrs;
  const children = [];
  node.forEach((child) => children.push(outline(child)));
  return [node.type.name, { level, checked, order, language, src }, ...children];
}
const textOf = (view) => view.state.doc.textBetween(0, view.state.doc.content.size, " ", " ").split(/\s+/).sort();
/** Do it, and check what holds for each action: the Markdown says all of the
 * new document, no text is lost, and one undo takes it back. */
async function expectChange(before, act, after, { losesNoText = true } = {}) {
  const view = await open(before);
  const original = view.state.doc, text = textOf(view);
  await act();
  expect(markdown()).toBe(after);
  if (losesNoText) expect(textOf(view)).toEqual(text);
  const changed = outline(view.state.doc);
  if (!view.state.doc.eq(original)) {
    await runCommand(TOPICS.EDITOR_UNDO, {});
    expect(outline(view.state.doc)).toEqual(outline(original));
  }
  wrapper.unmount();
  const reloaded = await open(after, { select: false });
  expect(outline(reloaded.state.doc)).toEqual(changed);
}
const markdown = () => wrapper.vm.getMarkdown();
/** Titles of the highlighted toolbar buttons. */
const lit = () => wrapper.findAll(".toolbar-btn.active").map((found) => found.attributes("title")).sort();
const button = (title) => wrapper.find(`.toolbar-btn[title="${title}"]`);

const heading = (level) => [
  ["one\n\nt|wo\n", `one\n\n${"#".repeat(level)} two\n`],
  [`one\n\n${level === 2 ? "#" : "##"} t|wo\n`, `one\n\n${"#".repeat(level)} two\n`],
  // The first line of an item can't be a heading here, a later one can.
  ["* t|wo\n", "* two\n"],
  ["* one\n\n  t|wo\n", `* one\n\n  ${"#".repeat(level)} two\n`],
];
/** What both list buttons do, with the marker of their own kind and of the
 * other one. */
const list = (own, other, first = own, second = own === "1." ? "2." : own) => [
  ["one\n\nt|wo\n", `one\n\n${first} two\n`],
  // A heading becomes an item with its text and its marks.
  ["one\n\n## t|wo **bold**\n\nthree\n", `one\n\n${first} two **bold**\n\nthree\n`],
  // The other kind of list switches, all of it, and only that list.
  [`${other} one\n${other} t|wo\n${other} three\n`, own === "1." ? "1. one\n2. two\n3. three\n" : "* one\n* two\n* three\n"],
  [`${other} one\n    ${other} t|wo\n`, own === "1." ? "* one\n  1. two\n" : "1. one\n   * two\n"],
  [`${other} t|wo\n    ${other} one\n`, own === "1." ? "1. two\n   * one\n" : "* two\n  1. one\n"],
  // Ticks stay.
  [`${other} [ ] one\n${other} [x] t|wo\n`, own === "1." ? "1. [ ] one\n2. [x] two\n" : "* [ ] one\n* [x] two\n"],
  // The same kind again: the item leaves the list.
  [`${own} t|wo\n`, "two\n"],
  [`${first} one\n${second} t|wo\n`, `${first} one\n\ntwo\n`],
  [`${first} t|wo\n${second} three\n`, `two\n\n${second} three\n`],
  [`${first} one\n    ${first} t|wo\n`, own === "1." ? "1. one\n2. two\n" : "* one\n* two\n"],
  // Several blocks: one item each.
  ["o|ne\n\ntwo\n\nthr|ee\n", own === "1." ? "1. one\n2. two\n3. three\n" : "* one\n* two\n* three\n"],
  ["# o|ne\n\ntwo\n\n### thr|ee\n", own === "1." ? "1. one\n2. two\n3. three\n" : "* one\n* two\n* three\n"],
  [`${first} o|ne\n${second} t|wo\n`, "one\n\ntwo\n"],
  [`o|ne\n\n${other} two\n\nthr|ee\n`, own === "1." ? "1. one\n2. two\n3. three\n" : "* one\n* two\n* three\n"],
  [`${first} o|ne\n\nt|wo\n`, own === "1." ? "1. one\n2. two\n" : "* one\n* two\n"],
  // Next to a list of its kind, a new item joins it.
  [`${first} one\n\nt|wo\n\n${own} three\n`, own === "1." ? "1. one\n2. two\n3. three\n" : "* one\n* two\n* three\n"],
  // Quotes and code stay what they are.
  ["> t|wo\n", `> ${first} two\n`],
  ["o|ne\n\n```\ncode\n```\n\nt|wo\n", `${first} one\n\n\`\`\`\ncode\n\`\`\`\n\n${first} two\n`],
];

/** [document, Markdown afterwards] for each action, and its toolbar button. */
const EXPECTED = {
  [TOPICS.EDITOR_TOGGLE_BOLD]: { button: "Bold", cases: [["one |two|\n", "one **two**\n"], ["one **|two|**\n", "one two\n"]] },
  [TOPICS.EDITOR_TOGGLE_ITALIC]: { button: "Italic", cases: [["one |two|\n", "one *two*\n"], ["one *|two|*\n", "one two\n"]] },
  [TOPICS.EDITOR_TOGGLE_STRIKETHROUGH]: { button: "Strikethrough", cases: [["one |two|\n", "one ~~two~~\n"], ["one ~~|two|~~\n", "one two\n"]] },
  [TOPICS.EDITOR_TOGGLE_INLINE_CODE]: { button: "Inline code", cases: [["one |two|\n", "one `two`\n"], ["one `|two|`\n", "one two\n"]] },
  [TOPICS.EDITOR_HEADING_1]: { button: "Heading 1", cases: heading(1) },
  [TOPICS.EDITOR_HEADING_2]: { button: "Heading 2", cases: heading(2) },
  [TOPICS.EDITOR_HEADING_3]: { button: "Heading 3", cases: heading(3) },
  [TOPICS.EDITOR_HEADING_4]: { cases: heading(4) },
  [TOPICS.EDITOR_HEADING_5]: { cases: heading(5) },
  [TOPICS.EDITOR_HEADING_6]: { cases: heading(6) },
  [TOPICS.EDITOR_PARAGRAPH]: { cases: [["## t|wo\n", "two\n"]] },
  [TOPICS.EDITOR_BULLET_LIST]: { button: "Bullet list", cases: [
    ...list("*", "1."),
    ["* [x] t|wo\n", "two\n"],
    ["1. one\n2. two\n   * thr|ee\n   * four\n", "1. one\n2. two\n3. three\n   * four\n"],
    ["* o|ne\n  * t|wo\n    1. three\n", "one\n\n* two\n  1. three\n"],
    ["1. o|ne\n   * t|wo\n2. three\n", "* one\n  * two\n* three\n"],
  ] },
  [TOPICS.EDITOR_ORDERED_LIST]: { button: "Ordered list", cases: [
    ...list("1.", "*"),
    ["1. one\n2. t|wo\n3. three\n4. four\n", "1. one\n\ntwo\n\n3. three\n4. four\n"],
    ["5. o|ne\n6. two\n7. thr|ee\n8. four\n", "one\n\ntwo\n\nthree\n\n8. four\n"],
    ["* one\n* two\n  1. thr|ee\n", "* one\n* two\n* three\n"],
    ["1. t|wo\n   1. one\n2. [x] three\n", "two\n\n1. one\n2. [x] three\n"],
    // A number that would change keeps the lists apart.
    ["5. t|wo\n   1. one\n6. [x] three\n", "two\n\n1. one\n\n6) [x] three\n"],
    ["* one\n\n  5. t|wo\n  6. three\n", "* one\n* two\n  1. three\n"],
    ["1. one\n\nt|wo\n\n7. three\n", "1. one\n2. two\n\n7) three\n"],
  ] },
  [TOPICS.EDITOR_CHECKLIST_TOGGLE]: { cases: [["one\n\nt|wo\n", "one\n\n* [ ] two\n"]] },
  [TOPICS.EDITOR_CODE_BLOCK]: { button: "Code block", cases: [
    ["one\n\nt|wo\n", "one\n\n```\ntwo\n```\n"],
    ["one\nt|wo\n", "```\none\ntwo\n```\n"],
    ["* one\n\n  t|wo\n", "* one\n\n  ```\n  two\n  ```\n"],
    ["> t|wo\n", "> ```\n> two\n> ```\n"],
    ["* t|wo\n", "* two\n"],
  ] },
  [TOPICS.EDITOR_BLOCKQUOTE]: { button: "Quote", cases: [
    ["one\n\nt|wo\n", "one\n\n> two\n"],
    ["> t|wo\n", "two\n"],
    ["> one\n>\n> t|wo\n\nthree\n", "one\n\ntwo\n\nthree\n"],
    ["> one\n>\n> > t|wo\n", "> one\n>\n> two\n"],
    ["> * t|wo\n> * three\n", "* two\n* three\n"],
    ["* one\n\n  > t|wo\n", "* one\n\n  two\n"],
    ["o|ne\n\n## t|wo\n", "> one\n>\n> ## two\n"],
    ["> o|ne\n>\n> t|wo\n", "one\n\ntwo\n"],
    ["> o|ne\n\nt|wo\n", "> one\n>\n> two\n"],
    ["o|ne\n\n* two\n* thr|ee\n", "> one\n>\n> * two\n> * three\n"],
    ["> o|ne\n\ntwo\n\n> thr|ee\n", "> one\n>\n> two\n>\n> three\n"],
    ["* one\n\n> * t|wo\n", "* one\n* two\n"],
    ["1. [x] one\n\n> 1. [x] t|wo\n\n1. [x] three\n", "1. [x] one\n2. [x] two\n3. [x] three\n"],
  ] },
  [TOPICS.EDITOR_HARD_BREAK]: { cases: [["t|wo\n", "t\\\nwo\n"]] },
  [TOPICS.EDITOR_LIST_INDENT]: { cases: [["* one\n* t|wo\n", "* one\n  * two\n"]] },
  [TOPICS.EDITOR_LIST_OUTDENT]: { cases: [["* one\n  * t|wo\n", "* one\n* two\n"]] },
  // These two follow an edit, see below.
  [TOPICS.EDITOR_UNDO]: { cases: [] },
  [TOPICS.EDITOR_REDO]: { cases: [] },
  // Opens the link field, see below.
  [TOPICS.EDITOR_INSERT_LINK]: { button: "Link", cases: [] },
};

describe("each rich editor action leaves its Markdown", () => {
  it("covers every action and every toolbar button", async () => {
    expect(Object.keys(EXPECTED).sort()).toEqual(
      [...Object.keys(wysiwygCommandMap), ...Object.keys(wysiwygToolbarActionMap)].sort(),
    );
    await open("t|wo\n");
    expect(wrapper.findAll(".toolbar-btn").map((found) => found.attributes("title")).sort())
      .toEqual(Object.values(EXPECTED).flatMap((row) => row.button ?? []).sort());
  });

  // Shortcuts and the command palette both publish the action.
  it.each(Object.entries(EXPECTED).flatMap(([action, { cases }]) => cases.map((row) => [action, ...row])))(
    "%s: %j becomes %j",
    (action, before, after) => expectChange(before, () => runCommand(action, {}), after, {
      losesNoText: action !== TOPICS.EDITOR_HARD_BREAK,
    }),
  );

  it.each(Object.values(EXPECTED).flatMap(({ button, cases }) => button ? cases.map((row) => [button, ...row]) : []))(
    "the %s button: %j becomes %j",
    (title, before, after) => expectChange(before, () => button(title).trigger("click"), after),
  );

  it("undo and redo step through a heading", async () => {
    await open("t|wo\n");
    const seen = [];
    for (const action of [TOPICS.EDITOR_HEADING_2, TOPICS.EDITOR_UNDO, TOPICS.EDITOR_REDO]) {
      await runCommand(action, {});
      seen.push(markdown());
    }
    expect(seen).toEqual(["## two\n", "two\n", "## two\n"]);
  });
});

describe("a link in the rich editor", () => {
  const openers = [
    ["button", () => button("Link").trigger("click")],
    ["shortcut or palette", () => runCommand(TOPICS.EDITOR_INSERT_LINK, {})],
  ];
  describe.each(openers)("from the %s", (_name, openField) => {
    it.each([
      ["selected text becomes the link", "one |two|\n", "", "one [two](http://new.test/)\n"],
      ["without a selection the address is the text", "one t|wo\n", "", "one t<http://new.test/>wo\n"],
      ["a selected link gets the new address", "one [|two|](http://old.test/)\n", "http://old.test/", "one [two](http://new.test/)\n"],
      ["a caret in a link changes that whole link", "one [t|wo **words**](http://old.test/) end\n", "http://old.test/", "one [two **words**](http://new.test/) end\n"],
      ["code takes no link", "```\nt|wo\n```\n", "", "```\ntwo\n```\n"],
    ])("%s", async (_case, before, shown, after) => {
      await open(before);
      await openField();
      await flushPromises();
      const field = wrapper.find(".link-input");
      expect(field.element.value).toBe(shown);
      await field.setValue("http://new.test/");
      await button("Apply link").trigger("click");
      expect(markdown()).toBe(after);
      expect(wrapper.find(".link-input").exists()).toBe(false);
    });
  });
  it("Enter applies the address, but not while a character is composed", async () => {
    await open("one |two|\n");
    await button("Link").trigger("click");
    const field = wrapper.find(".link-input");
    await field.setValue("http://new.test/");
    await field.trigger("keydown", { key: "Enter", isComposing: true });
    expect([markdown(), wrapper.find(".link-input").exists()]).toEqual(["one two\n", true]);
    await field.trigger("keydown", { key: "Enter" });
    expect([markdown(), wrapper.find(".link-input").exists()]).toEqual(["one [two](http://new.test/)\n", false]);
  });
  it("Escape closes the field and changes nothing", async () => {
    await open("one |two|\n");
    await button("Link").trigger("click");
    const field = wrapper.find(".link-input");
    await field.setValue("http://new.test/");
    await field.trigger("keydown", { key: "Escape" });
    expect([markdown(), wrapper.find(".link-input").exists()]).toEqual(["one two\n", false]);
  });
  it.each([
    ["the whole link at a caret", "one [t|wo **words**](http://old.test/) end\n", "one two **words** end\n"],
    ["only that link", "[a](http://a.test/)[t|wo](http://old.test/)[b](http://a.test/)\n", "[a](http://a.test/)two[b](http://a.test/)\n"],
    ["the selected text's link", "one [|two| words](http://old.test/)\n", "one two [words](http://old.test/)\n"],
    ["nothing outside a link", "one t|wo [three](http://old.test/)\n", "one two [three](http://old.test/)\n"],
  ])("Remove link removes %s and keeps the text", async (_case, before, after) => {
    await open(before);
    await button("Link").trigger("click");
    await button("Remove link").trigger("click");
    expect(markdown()).toBe(after);
    expect(lit()).toEqual([]);
  });
});

describe("the toolbar highlights what is active", () => {
  // [document, exactly the buttons that are lit]
  const STATES = [
    ["t|wo\n", []],
    ["|two|\n", []],
    ["one **bold** *italic* ~~strike~~ `code` [link](http://old.test/) t|wo\n", []],
    ["**t|wo**\n", ["Bold"]],
    ["**|two|**\n", ["Bold"]],
    ["*t|wo*\n", ["Italic"]],
    ["*|two|*\n", ["Italic"]],
    ["~~t|wo~~\n", ["Strikethrough"]],
    ["~~|two|~~\n", ["Strikethrough"]],
    ["`t|wo`\n", ["Inline code"]],
    ["`|two|`\n", ["Inline code"]],
    ["[t|wo](http://old.test/)\n", ["Link"]],
    ["[|two|](http://old.test/)\n", ["Link"]],
    ["***~~t|wo~~***\n", ["Bold", "Italic", "Strikethrough"]],
    ["# t|wo\n", ["Heading 1"]],
    ["## t|wo\n", ["Heading 2"]],
    ["### t|wo\n", ["Heading 3"]],
    ["#### t|wo\n", []],
    ["```\nt|wo\n```\n", ["Code block"]],
    ["> t|wo\n", ["Quote"]],
    ["* t|wo\n", ["Bullet list"]],
    ["1. t|wo\n", ["Ordered list"]],
    // There is no checklist button: a checklist is a bullet or ordered list.
    ["* [ ] t|wo\n", ["Bullet list"]],
    ["1. [x] t|wo\n", ["Ordered list"]],
    // The innermost list decides.
    ["* one\n  1. t|wo\n", ["Ordered list"]],
    ["1. one\n   * t|wo\n", ["Bullet list"]],
    ["1. t|wo\n   * one\n", ["Ordered list"]],
    ["* one\n\nt|wo\n", []],
    ["> * *t|wo*\n", ["Bullet list", "Italic", "Quote"]],
  ];
  it("covers every toolbar button", async () => {
    await open("t|wo\n");
    const titles = wrapper.findAll(".toolbar-btn").map((found) => found.attributes("title"));
    expect([...new Set(STATES.flatMap(([, buttons]) => buttons))].sort()).toEqual(titles.sort());
  });
  it.each(STATES)("%j lights %j", async (document, buttons) => {
    await open(document);
    await flushPromises();
    expect(lit()).toEqual(buttons);
  });
  it.each(["Bold", "Italic", "Strikethrough"])("%s lights for the text that will be typed", async (title) => {
    await open("t|wo\n");
    await button(title).trigger("click");
    await flushPromises();
    expect(lit()).toEqual([title]);
    await button(title).trigger("click");
    await flushPromises();
    expect(lit()).toEqual([]);
  });
  it.each([["* two\n", "Bullet list"], ["## two\n\nthree\n", "Heading 2"]])("%j with everything selected lights %s", async (document, title) => {
    const view = await open(document, { select: false });
    view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
    await flushPromises();
    expect(lit()).toEqual([title]);
  });
  it("shows the state of the start of the note when it opens", async () => {
    await open("# two\n", { select: false });
    await flushPromises();
    expect(lit()).toEqual(["Heading 1"]);
  });
});

describe("buttons that can't work at the cursor are disabled", () => {
  const BLOCKS = ["Heading 1", "Heading 2", "Heading 3", "Code block"];
  it.each([
    ["t|wo\n", []],
    ["# t|wo\n", []],
    ["```\nt|wo\n```\n", []],
    ["> t|wo\n", []],
    ["* t|wo\n", BLOCKS],
    ["1. [ ] t|wo\n", BLOCKS],
    ["* one\n  * t|wo\n", BLOCKS],
    // A later line of an item can be any block.
    ["* one\n\n  t|wo\n", []],
    // Possible for one of the selected blocks.
    ["* o|ne\n\nt|wo\n", []],
  ])("%j: %j", async (document, titles) => {
    await open(document);
    await flushPromises();
    const disabled = wrapper.findAll('.toolbar-btn[aria-disabled="true"]').map((found) => found.attributes("title"));
    expect(disabled).toEqual(titles);
  });
});

it("a table cell takes no heading, code block or list", async () => {
  const table = "| two |\n| --- |\n| three |\n";
  const view = await open("two\n", { select: false });
  held.editor().action((ctx) => view.dispatch(
    view.state.tr.replaceWith(0, view.state.doc.content.size, ctx.get(parserCtx)(table).content),
  ));
  view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(4))));
  await flushPromises();
  expect(view.state.selection.$from.parent.textContent).toBe("two");
  const before = markdown();
  for (const title of ["Heading 1", "Code block", "Bullet list", "Ordered list"]) await button(title).trigger("click");
  expect([button("Heading 1").attributes("aria-disabled"), button("Code block").attributes("aria-disabled"), markdown()])
    .toEqual(["true", "true", before]);
});

it("a command after quick typing is undone alone", async () => {
  const view = await open("t|wo\n");
  view.dispatch(view.state.tr.insertText("yped t"));
  await runCommand(TOPICS.EDITOR_BULLET_LIST, {});
  expect(markdown()).toBe("* typed two\n");
  await runCommand(TOPICS.EDITOR_UNDO, {});
  expect(markdown()).toBe("typed two\n");
});

it("an edit keeps the ticks of a numbered list after another one", async () => {
  const quoted = "1. one\n\n> 1) [x] three\n> 2) [ ] four\n";
  await expectChange(`${quoted}\nt|wo\n`, () => runCommand(TOPICS.EDITOR_HEADING_2, {}), `${quoted}\n## two\n`);
  wrapper.unmount();
  await expectChange("1. one\n\n> * [x] t|wo\n", () => runCommand(TOPICS.EDITOR_ORDERED_LIST, {}), "1. one\n\n> 1) [x] two\n");
});

it("code keeps what is not plain text", async () => {
  await open("one ![alt](pic.png)\\\nt|wo\n");
  await runCommand(TOPICS.EDITOR_CODE_BLOCK, {});
  expect(markdown()).toBe("```\none ![alt](pic.png)\ntwo\n```\n");
});
