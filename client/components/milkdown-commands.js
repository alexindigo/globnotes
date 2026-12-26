// SPDX-License-Identifier: LGPL-3.0-only

/** Milkdown toolbar command map + active-state helpers.
 * Wraps the preset commands into named actions the toolbar can call,
 * and reads the current ProseMirror selection to light up active
 * buttons. Kept framework-free (plain functions over the editor). */

import { commandsCtx, editorViewCtx } from "@milkdown/core";
import { redoCommand, undoCommand } from "@milkdown/plugin-history";
import {
  createCodeBlockCommand,
  insertHardbreakCommand,
  liftListItemCommand,
  sinkListItemCommand,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleStrongCommand,
  turnIntoTextCommand,
  wrapInBlockquoteCommand,
  wrapInBulletListCommand,
  wrapInHeadingCommand,
  wrapInOrderedListCommand,
} from "@milkdown/preset-commonmark";
import { toggleStrikethroughCommand } from "@milkdown/preset-gfm";

import { toggleChecklist } from "./milkdown-checklist.js";

/** Name → { call } where call(ctx) dispatches the ProseMirror command. */
const commands = {
  bold: (ctx) => ctx.get(commandsCtx).call(toggleStrongCommand.key),
  italic: (ctx) => ctx.get(commandsCtx).call(toggleEmphasisCommand.key),
  strike: (ctx) => ctx.get(commandsCtx).call(toggleStrikethroughCommand.key),
  inlineCode: (ctx) => ctx.get(commandsCtx).call(toggleInlineCodeCommand.key),
  blockquote: (ctx) =>
    ctx.get(commandsCtx).call(wrapInBlockquoteCommand.key),
  bulletList: (ctx) =>
    ctx.get(commandsCtx).call(wrapInBulletListCommand.key),
  orderedList: (ctx) =>
    ctx.get(commandsCtx).call(wrapInOrderedListCommand.key),
  codeBlock: (ctx) => ctx.get(commandsCtx).call(createCodeBlockCommand.key),
  paragraph: (ctx) => ctx.get(commandsCtx).call(turnIntoTextCommand.key),
  hardBreak: (ctx) => ctx.get(commandsCtx).call(insertHardbreakCommand.key),
  listIndent: (ctx) => ctx.get(commandsCtx).call(sinkListItemCommand.key),
  listOutdent: (ctx) => ctx.get(commandsCtx).call(liftListItemCommand.key),
  undo: (ctx) => ctx.get(commandsCtx).call(undoCommand.key),
  redo: (ctx) => ctx.get(commandsCtx).call(redoCommand.key),
  checklist: (ctx) => {
    const view = ctx.get(editorViewCtx);
    toggleChecklist(view.state, view.dispatch);
  },
};

/** Dispatch a named command. `h1`..`h6` wrap into a heading of that
 * level. Returns false when the editor isn't ready. Refocuses the editor
 * afterward: real-browser clicks move focus off the contenteditable, which
 * dims/drops the native selection highlight; state.selection survives, so
 * refocusing repaints it. */
export function callCommand(editor, name) {
  if (!editor) return false;
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    if (/^h[1-6]$/.test(name)) {
      // The level itself: anything else is stored as it is and saved as text.
      ctx.get(commandsCtx).call(wrapInHeadingCommand.key, Number(name.slice(1)));
    } else {
      const fn = commands[name];
      if (fn) fn(ctx);
    }
    view.focus();
  });
  return true;
}

/** Read which formatting marks/block nodes are active in the current
 * selection so toolbar buttons can show an active state. */
export function readActive(editor) {
  if (!editor) return {};
  return editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state } = view;
    const { from, to, empty, $from } = state.selection;
    const hasMark = (mark) => {
      if (!mark) return false;
      if (empty) {
        return !!mark.isInSet(state.storedMarks || $from.marks());
      }
      return state.doc.rangeHasMark(from, to, mark);
    };
    const schema = state.schema;
    return {
      bold: hasMark(schema.marks.strong),
      italic: hasMark(schema.marks.em),
      strike: hasMark(schema.marks.strikethrough),
      inlineCode: hasMark(schema.marks.code),
      heading: (() => {
        const node = findParent($from, "heading")
          || ($from.parent.type.name === "heading" ? $from.parent : null);
        return node ? "h" + (node.attrs.level || 1) : null;
      })(),
      blockquote: !!findParent($from, "blockquote")
        || $from.parent.type.name === "blockquote",
      bulletList: !!findParent($from, "bulletList"),
      orderedList: !!findParent($from, "orderedList"),
      codeBlock: $from.parent.type.name === "code_block",
      link: !!findLinkMark(view),
    };
  });
}

/** The link mark in the current selection/cursor, or null. Returns the
 * mark so callers can read `href` for the link popover. */
function findLinkMark(view) {
  const { state } = view;
  const { empty, $from, from, to } = state.selection;
  const linkType = state.schema.marks.link;
  if (!linkType) return null;
  if (empty) {
    return $from.marks().find((m) => m.type === linkType) ?? null;
  }
  let found = null;
  state.doc.nodesBetween(from, to, (node) => {
    if (node.isText) {
      const m = node.marks.find((x) => x.type === linkType);
      if (m && !found) found = m;
    }
  });
  return found;
}

/** Address of the link at the cursor/selection, for the popover, or null
 * when there is none. */
export function readLink(editor) {
  if (!editor) return null;
  return editor.action((ctx) => {
    const mark = findLinkMark(ctx.get(editorViewCtx));
    return mark ? { href: mark.attrs.href || "" } : null;
  });
}

/** Start and end of the text around `$pos` that has `mark`. */
function markRange($pos, mark) {
  const { parent } = $pos;
  const has = (index) => mark.isInSet(parent.maybeChild(index)?.marks ?? []);
  let first = $pos.index();
  // At its end, the mark is on the text before the cursor.
  if (!has(first)) first--;
  let last = first;
  while (first > 0 && has(first - 1)) first--;
  while (has(last + 1)) last++;
  return { from: $pos.posAtIndex(first), to: $pos.posAtIndex(last + 1) };
}

/** Link the selected text, or the whole link that the cursor is in, to
 * `href`. A cursor elsewhere gets the address itself as a link. */
export function insertLinkCommand(editor, href) {
  if (!editor) return;
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state, dispatch } = view;
    const { empty, $from } = state.selection;
    const linkType = state.schema.marks.link;
    const link = linkType.create({ href });
    const existing = empty ? findLinkMark(view) : null;
    if (!empty || existing) {
      const { from, to } = existing ? markRange($from, existing) : state.selection;
      dispatch(state.tr.addMark(from, to, link));
    } else if ($from.parent.type.allowsMarkType(linkType)) {
      dispatch(state.tr.insert($from.pos, state.schema.text(href, [link])));
    }
    view.focus();
  });
}

/** Remove the link mark from the current selection/cursor. */
export function removeLinkCommand(editor) {
  if (!editor) return;
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state, dispatch } = view;
    const { empty, $from, from, to } = state.selection;
    const linkType = state.schema.marks.link;
    if (!linkType) return;
    if (empty) {
      const mark = $from.marks().find((m) => m.type === linkType);
      if (mark) dispatch(state.tr.removeStoredMark(mark));
    } else {
      dispatch(state.tr.removeMark(from, to, linkType));
    }
    view.focus();
  });
}

function findParent($pos, type) {
  for (let d = $pos.depth; d > 0; d--) {
    if ($pos.node(d).type.name === type) return $pos.node(d);
  }
  return null;
}
