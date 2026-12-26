// Every action of the rich editor, run in the real one with its real toolbar,
// and held to the Markdown it leaves.
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { editorViewCtx } from "@milkdown/core";
import { TextSelection } from "prosemirror-state";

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

/** Open Markdown with "two" selected ("|two|") or the caret in it ("t|wo"). */
async function open(marked) {
  wrapper = mount(WysiwygEditor, {
    attachTo: document.body,
    props: { initialValue: marked.replaceAll("|", "") },
  });
  await vi.waitFor(() => expect(wrapper.vm.getSnapshot().ready).toBe(true));
  const view = held.editor().action((ctx) => ctx.get(editorViewCtx));
  let start;
  view.state.doc.descendants((node, pos) => {
    if (node.isText && node.text.includes("two")) start = pos + node.text.indexOf("two");
  });
  const [from, to] = marked.includes("|two|") ? [start, start + 3] : [start + 1, start + 1];
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
}
const markdown = () => wrapper.vm.getMarkdown();
const button = (title) => wrapper.find(`.toolbar-btn[title="${title}"]`);

const heading = (level) => [
  ["one\n\nt|wo\n", `one\n\n${"#".repeat(level)} two\n`],
  [`one\n\n${level === 2 ? "#" : "##"} t|wo\n`, `one\n\n${"#".repeat(level)} two\n`],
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
  [TOPICS.EDITOR_BULLET_LIST]: { button: "Bullet list", cases: [["one\n\nt|wo\n", "one\n\n* two\n"]] },
  [TOPICS.EDITOR_ORDERED_LIST]: { button: "Ordered list", cases: [["one\n\nt|wo\n", "one\n\n1. two\n"]] },
  [TOPICS.EDITOR_CHECKLIST_TOGGLE]: { cases: [["one\n\nt|wo\n", "one\n\n* [ ] two\n"]] },
  [TOPICS.EDITOR_CODE_BLOCK]: { button: "Code block", cases: [["one\n\nt|wo\n", "one\n\n```\ntwo\n```\n"]] },
  [TOPICS.EDITOR_BLOCKQUOTE]: { button: "Quote", cases: [["one\n\nt|wo\n", "one\n\n> two\n"]] },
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
    async (action, before, after) => {
      await open(before);
      await runCommand(action, {});
      expect(markdown()).toBe(after);
    },
  );

  it.each(Object.values(EXPECTED).flatMap(({ button, cases }) => button ? cases.map((row) => [button, ...row]) : []))(
    "the %s button: %j becomes %j",
    async (title, before, after) => {
      await open(before);
      await button(title).trigger("click");
      expect(markdown()).toBe(after);
    },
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
  it("Remove link keeps the text", async () => {
    await open("one [|two|](http://old.test/)\n");
    await button("Link").trigger("click");
    await button("Remove link").trigger("click");
    expect(markdown()).toBe("one two\n");
  });
});
