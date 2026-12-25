// @vitest-environment jsdom
// The rich editor's checklist toggle, run in a real Milkdown editor and held
// to the source editor's result for the same document and selection.
import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { defaultValueCtx, Editor, editorViewCtx, rootCtx, serializerCtx } from "@milkdown/core";
import { history } from "@milkdown/plugin-history";
import { commonmark } from "@milkdown/preset-commonmark";
import { gfm } from "@milkdown/preset-gfm";
import { AllSelection, TextSelection } from "prosemirror-state";

import { TOPICS } from "../bus/index.js";
import { callCommand } from "../components/milkdown-commands.js";
import { toggleChecklist } from "../components/milkdown-checklist.js";
import {
  frontmatterDocSchema,
  frontmatterFallbackView,
  frontmatterRemark,
  frontmatterSchema,
} from "../frontmatter-node.js";
import { sourceActionMap } from "../sourceEditorActions.js";
import { wysiwygCommandMap } from "../wysiwygEditorActions.js";

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function richEditor(markdown) {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const editor = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, root);
      ctx.set(defaultValueCtx, markdown);
    })
    .use(commonmark).use(gfm)
    .use(frontmatterRemark).use(frontmatterSchema)
    .use(frontmatterDocSchema).use(frontmatterFallbackView)
    .use(history)
    .create();
  cleanups.push(async () => { await editor.destroy(); root.remove(); });
  const view = editor.action((ctx) => ctx.get(editorViewCtx));
  return {
    view,
    command: (name) => callCommand(editor, name),
    toggle: () => callCommand(editor, wysiwygCommandMap[TOPICS.EDITOR_CHECKLIST_TOGGLE]),
    markdown: () => editor.action((ctx) => ctx.get(serializerCtx)(view.state.doc)),
  };
}

/** Markdown as the rich editor writes it, so only meaning is compared. */
const normalized = async (markdown) => (await richEditor(markdown)).markdown();

/** One character into `word`, so the caret is inside the text on both sides. */
function richPosition(doc, word) {
  let found = null;
  doc.descendants((node, pos) => {
    if (found === null && node.isText && node.text.includes(word)) {
      found = pos + node.text.indexOf(word) + 1;
    }
  });
  if (found === null) throw new Error(`No text in the rich editor: ${word}`);
  return found;
}

function selectRich(view, from, to = from) {
  const { doc, tr } = view.state;
  view.dispatch(tr.setSelection(
    TextSelection.create(doc, richPosition(doc, from), richPosition(doc, to)),
  ));
}

function sourceToggled(markdown, from, to = from) {
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc: markdown }) });
  cleanups.push(() => view.destroy());
  view.dispatch({
    selection: EditorSelection.range(markdown.indexOf(from) + 1, markdown.indexOf(to) + 1),
  });
  sourceActionMap[TOPICS.EDITOR_CHECKLIST_TOGGLE](view);
  return view.state.doc.toString();
}

async function richToggled(markdown, from, to) {
  const editor = await richEditor(markdown);
  selectRich(editor.view, from, to);
  editor.toggle();
  editor.view.state.doc.check();
  return editor;
}

describe("rich editor checklist toggle matches the source editor", () => {
  it.each([
    ["paragraph", "milk", "milk"],
    ["paragraph between others", "one\n\nmilk\n\ntwo", "milk"],
    ["paragraph with marks", "buy **milk** [here](http://a.b)", "milk"],
    ["heading", "## milk", "milk"],
    ["heading before text", "# milk\n\ntext", "milk"],
    ["bullet item", "- milk", "milk"],
    ["bullet item among others", "- one\n- milk\n- two", "milk"],
    ["ordered item", "1. milk", "milk"],
    ["last ordered item", "1. one\n2. two\n3. milk", "milk"],
    ["unchecked item", "- [ ] milk", "milk"],
    ["checked item", "- [x] milk", "milk"],
    ["nested bullet item", "- one\n  - milk\n  - two", "milk"],
    ["parent of a nested item", "- milk\n  - one", "milk"],
    ["nested ordered item", "- one\n  1. milk", "milk"],
    ["nested checked item", "- [ ] one\n  - [x] milk", "milk"],
    ["ordered parent of a nested item", "1. milk\n   - one", "milk"],
    ["block quote", "> milk", "milk"],
    ["first paragraph of a quote", "> milk\n>\n> one", "milk"],
    ["last paragraph of a quote", "> one\n>\n> milk", "milk"],
    ["second paragraph of an item", "- one\n\n  milk", "milk"],
    ["quote inside an item", "- one\n\n  > milk", "milk"],
    ["paragraph after frontmatter", "---\ntitle: x\n---\n\nmilk", "milk"],
  ])("%s", async (_, markdown, word) => {
    const editor = await richToggled(markdown, word);
    expect(editor.markdown()).toBe(await normalized(sourceToggled(markdown, word)));
  });

  it.each([
    ["bullet items", "- one\n- two\n- three", "one", "two"],
    ["a whole ordered list", "1. one\n2. two\n3. three", "one", "three"],
    ["mixed checklist items", "- [ ] one\n- [x] two\n- three", "one", "three"],
    ["an item and its nested items", "- one\n  - two\n    1. three", "one", "three"],
    ["blocks of every kind", "# one\n- two\n- [x] three\n1. four\n> five", "one", "five"],
  ])("selection over %s", async (_, markdown, from, to) => {
    const editor = await richToggled(markdown, from, to);
    expect(editor.markdown()).toBe(await normalized(sourceToggled(markdown, from, to)));
  });
});

describe("rich editor checklist toggle where the document models differ", () => {
  it.each([
    // The source editor also turns the blank lines between into empty items.
    ["paragraphs become one list", "one\n\ntwo\n\nthree", "one", "three", "* [ ] one\n* [ ] two\n* [ ] three\n"],
    // The source editor leaves "2. two" where Markdown may read it as text.
    ["an ordered list keeps its other numbers", "1. one\n2. two\n3. three", "two", "two", "1. one\n\n* [ ] two\n\n3. three\n"],
    // The source editor would write the marker twice: "- [ ] [ ] one".
    ["a numbered checklist item flips", "1. [ ] one\n2. [x] two", "one", "two", "1. [x] one\n2. [ ] two\n"],
    // The source editor would write "- [ ] - one".
    ["a quoted list item stays quoted", "> - one", "one", "one", "> * [ ] one\n"],
    ["a quoted checklist item flips", "> - [ ] one", "one", "one", "> * [x] one\n"],
    // The source editor would write "- [ ] > one".
    ["a nested quote is left entirely", "> > one", "one", "one", "* [ ] one\n"],
    // A paragraph is one block, however many source lines it has.
    ["a wrapped paragraph is one item", "one\ntwo", "two", "two", "* [ ] one\n  two\n"],
    ["a selection skips a code block", "one\n\n```\ntwo\n```\n\nthree", "one", "three", "* [ ] one\n\n```\ntwo\n```\n\n* [ ] three\n"],
  ])("%s", async (_, markdown, from, to, expected) => {
    expect((await richToggled(markdown, from, to)).markdown()).toBe(expected);
  });

  // The document has no blank lines, so the list already there sets the spacing.
  describe.each([["paragraph", "milk"], ["heading", "## milk"]])("a %s joining a list", (_, line) => {
    const TIGHT = "- one\n- two", LOOSE = "- one\n\n- two";
    const TIGHT_BELOW = "- three\n- four", LOOSE_BELOW = "- three\n\n- four";
    it.each([
      ["above a tight list", [line, TIGHT], "* [ ] milk\n* one\n* two\n"],
      ["above a loose list", [line, LOOSE], "* [ ] milk\n\n* one\n\n* two\n"],
      ["below a tight list", [TIGHT, line], "* one\n* two\n* [ ] milk\n"],
      ["below a loose list", [LOOSE, line], "* one\n\n* two\n\n* [ ] milk\n"],
      ["between tight lists", [TIGHT, line, TIGHT_BELOW], "* one\n* two\n* [ ] milk\n* three\n* four\n"],
      ["between loose lists", [LOOSE, line, LOOSE_BELOW], "* one\n\n* two\n\n* [ ] milk\n\n* three\n\n* four\n"],
      ["between a tight and a loose list", [TIGHT, line, LOOSE_BELOW], "* one\n\n* two\n\n* [ ] milk\n\n* three\n\n* four\n"],
      ["between a loose and a tight list", [LOOSE, line, TIGHT_BELOW], "* one\n\n* two\n\n* [ ] milk\n\n* three\n\n* four\n"],
    ])("%s keeps its spacing", async (_, blocks, expected) => {
      const editor = await richEditor(blocks.join("\n\n"));
      const before = editor.view.state.doc;
      selectRich(editor.view, "milk");
      editor.toggle();
      expect(editor.markdown()).toBe(expected);
      editor.command("undo");
      expect(editor.view.state.doc.toJSON()).toEqual(before.toJSON());
    });
  });

  it("an empty line becomes an empty checklist item ready for text", async () => {
    const editor = await richEditor("");
    editor.toggle();
    const item = editor.view.state.doc.firstChild.firstChild;
    expect([item.type.name, item.attrs.checked, item.textContent]).toEqual(["list_item", false, ""]);
    editor.view.dispatch(editor.view.state.tr.insertText("milk"));
    expect(editor.markdown()).toBe("* [ ] milk\n");
  });

  it.each([
    ["code block", "```\nmilk\n```", "milk"],
    ["table cell", "| milk | b |\n| --- | --- |\n| c | d |", "milk"],
    ["table body cell", "| a | b |\n| --- | --- |\n| milk | d |", "milk"],
  ])("nothing changes in a %s", async (_, markdown, word) => {
    const editor = await richEditor(markdown);
    selectRich(editor.view, word);
    const before = editor.view.state.doc;
    expect(toggleChecklist(editor.view.state)).toBe(false);
    editor.toggle();
    expect(editor.view.state.doc).toBe(before);
  });
});

describe("rich editor checklist toggle as an edit", () => {
  const MIXED = "# one\n\n1. two\n2. three\n\n> four\n\n- [x] five\n\nsix";

  it("undoes in one step and redoes in one step", async () => {
    const editor = await richEditor(MIXED);
    const before = editor.view.state.doc;
    selectRich(editor.view, "one", "six");
    editor.toggle();
    const after = editor.view.state.doc;
    expect(after.eq(before)).toBe(false);
    editor.command("undo");
    expect(editor.view.state.doc.toJSON()).toEqual(before.toJSON());
    editor.command("redo");
    expect(editor.view.state.doc.toJSON()).toEqual(after.toJSON());
  });

  it.each([
    ["milk"], ["## milk"], ["1. one\n2. milk\n3. two"], ["> one\n>\n> milk"], ["- [ ] milk"], ["- one\n\nmilk"],
  ])("keeps the caret at every place in the text of %j", async (markdown) => {
    for (let offset = 0; offset <= 4; offset++) {
      const editor = await richEditor(markdown);
      const { view } = editor;
      const start = richPosition(view.state.doc, "milk") - 1;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, start + offset)));
      editor.toggle();
      const { $head, empty } = view.state.selection;
      expect([empty, $head.parent.textContent, $head.parentOffset]).toEqual([true, "milk", offset]);
    }
  });

  it("keeps a backward selection over several blocks", async () => {
    const editor = await richEditor(MIXED);
    selectRich(editor.view, "six", "one");
    editor.toggle();
    const { $anchor, $head } = editor.view.state.selection;
    expect([$anchor.parent.textContent, $anchor.parentOffset]).toEqual(["six", 1]);
    expect([$head.parent.textContent, $head.parentOffset]).toEqual(["one", 1]);
  });

  it("toggles the whole document from a select-all", async () => {
    const { view, ...editor } = await richEditor("one\n\n- two");
    view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
    editor.toggle();
    expect(editor.markdown()).toBe("* [ ] one\n* [ ] two\n");
  });

  it("reports availability without dispatching", async () => {
    const { view } = await richEditor("milk");
    const before = view.state;
    expect(toggleChecklist(before)).toBe(true);
    expect(view.state).toBe(before);
  });
});
