// SPDX-License-Identifier: LGPL-3.0-only

/** Milkdown toolbar command map + active-state helpers.
 * Wraps the preset commands into named actions the toolbar can call,
 * and reads the current ProseMirror selection to light up active
 * buttons. Kept framework-free (plain functions over the editor). */

import { commandsCtx, editorViewCtx, serializerCtx } from "@milkdown/core";
import { redoCommand, undoCommand } from "@milkdown/plugin-history";
import {
  blockquoteSchema,
  bulletListSchema,
  codeBlockSchema,
  emphasisSchema,
  headingSchema,
  inlineCodeSchema,
  insertHardbreakCommand,
  liftListItemCommand,
  linkSchema,
  orderedListSchema,
  sinkListItemCommand,
  strongSchema,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleStrongCommand,
  turnIntoTextCommand,
  wrapInHeadingCommand,
} from "@milkdown/preset-commonmark";
import { strikethroughSchema, toggleStrikethroughCommand } from "@milkdown/preset-gfm";
import { closeHistory } from "prosemirror-history";
import { AllSelection, Selection } from "prosemirror-state";

import { canSetBlock, makeCodeBlock, toggleList, toggleQuote } from "./milkdown-blocks.js";
import { toggleChecklist } from "./milkdown-checklist.js";

/** Name → { call } where call(ctx) dispatches the ProseMirror command. */
const commands = {
  bold: (ctx) => ctx.get(commandsCtx).call(toggleStrongCommand.key),
  italic: (ctx) => ctx.get(commandsCtx).call(toggleEmphasisCommand.key),
  strike: (ctx) => ctx.get(commandsCtx).call(toggleStrikethroughCommand.key),
  inlineCode: (ctx) => ctx.get(commandsCtx).call(toggleInlineCodeCommand.key),
  blockquote: (ctx) => run(ctx, toggleQuote),
  bulletList: (ctx) => runToggleList(ctx, bulletListSchema),
  orderedList: (ctx) => runToggleList(ctx, orderedListSchema),
  codeBlock: (ctx) =>
    run(ctx, makeCodeBlock(codeBlockSchema.type(ctx), (node) => inlineMarkdown(ctx, node))),
  paragraph: (ctx) => ctx.get(commandsCtx).call(turnIntoTextCommand.key),
  hardBreak: (ctx) => ctx.get(commandsCtx).call(insertHardbreakCommand.key),
  listIndent: (ctx) => ctx.get(commandsCtx).call(sinkListItemCommand.key),
  listOutdent: (ctx) => ctx.get(commandsCtx).call(liftListItemCommand.key),
  undo: (ctx) => ctx.get(commandsCtx).call(undoCommand.key),
  redo: (ctx) => ctx.get(commandsCtx).call(redoCommand.key),
  checklist: (ctx) => run(ctx, toggleChecklist),
};

function run(ctx, command) {
  const view = ctx.get(editorViewCtx);
  command(view.state, view.dispatch);
}

function runToggleList(ctx, schema) {
  const liftItem = ctx.get(commandsCtx).get(liftListItemCommand.key)();
  run(ctx, toggleList(schema.type(ctx), liftItem));
}

/** The Markdown of one inline node, such as an image. */
function inlineMarkdown(ctx, node) {
  const { topNodeType, nodes } = node.type.schema;
  return ctx.get(serializerCtx)(topNodeType.create(null, nodes.paragraph.create(null, node))).trim();
}

/** Dispatch a named command. `h1`..`h6` wrap into a heading of that
 * level. Returns false when the editor isn't ready. Refocuses the editor
 * afterward: real-browser clicks move focus off the contenteditable, which
 * dims/drops the native selection highlight; state.selection survives, so
 * refocusing repaints it. */
export function callCommand(editor, name) {
  if (!editor) return false;
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    // Undo takes back the command alone, not also what was just typed.
    view.dispatch(closeHistory(view.state.tr));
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
 * selection so toolbar buttons can show an active state, and whether a
 * heading or code block is possible there. */
export function readActive(editor) {
  return editor ? editor.action(activeFormatting) : {};
}

/** The same from inside the editor. The types come from Milkdown's own
 * schemas: a name it does not have would only never match. */
export function activeFormatting(ctx) {
  const { state } = ctx.get(editorViewCtx);
  const { from, to, empty } = state.selection;
  // Select all starts outside every block: the first one counts, as it does
  // for the same text selected by hand.
  const { $from } = state.selection instanceof AllSelection
    ? Selection.atStart(state.doc)
    : state.selection;
  const hasMark = (schema) => {
    const mark = schema.type(ctx);
    return empty
      ? !!mark.isInSet(state.storedMarks || $from.marks())
      : state.doc.rangeHasMark(from, to, mark);
  };
  const innermost = (...schemas) =>
    findParent($from, schemas.map((schema) => schema.type(ctx)));
  const heading = innermost(headingSchema);
  const list = innermost(bulletListSchema, orderedListSchema);
  return {
    bold: hasMark(strongSchema),
    italic: hasMark(emphasisSchema),
    strike: hasMark(strikethroughSchema),
    inlineCode: hasMark(inlineCodeSchema),
    heading: heading ? "h" + heading.attrs.level : null,
    blockquote: !!innermost(blockquoteSchema),
    bulletList: list?.type === bulletListSchema.type(ctx),
    orderedList: list?.type === orderedListSchema.type(ctx),
    codeBlock: !!innermost(codeBlockSchema),
    link: !!findLinkMark(ctx),
    canHeading: canSetBlock(state, headingSchema.type(ctx)),
    canCodeBlock: canSetBlock(state, codeBlockSchema.type(ctx)),
  };
}

/** The link mark in the current selection/cursor, or null. Returns the
 * mark so callers can read `href` for the link popover. */
function findLinkMark(ctx) {
  const { state } = ctx.get(editorViewCtx);
  const { empty, $from, from, to } = state.selection;
  const linkType = linkSchema.type(ctx);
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
    const mark = findLinkMark(ctx);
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

/** What a link command works on: the selection, or the whole link that the
 * cursor is in. Null for a cursor elsewhere. */
function linkedRange(ctx) {
  const { selection } = ctx.get(editorViewCtx).state;
  if (!selection.empty) return selection;
  const link = findLinkMark(ctx);
  return link && markRange(selection.$from, link);
}

/** Link the selected text, or the whole link that the cursor is in, to
 * `href`. A cursor elsewhere gets the address itself as a link. */
export function insertLinkCommand(editor, href) {
  if (!editor) return;
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const { state, dispatch } = view;
    const { $from } = state.selection;
    const linkType = linkSchema.type(ctx);
    const link = linkType.create({ href });
    const range = linkedRange(ctx);
    if (range) {
      dispatch(state.tr.addMark(range.from, range.to, link));
    } else if ($from.parent.type.allowsMarkType(linkType)) {
      dispatch(state.tr.insert($from.pos, state.schema.text(href, [link])));
    }
    view.focus();
  });
}

/** Remove the link from the selected text, or the whole link that the cursor
 * is in. The text stays. */
export function removeLinkCommand(editor) {
  if (!editor) return;
  editor.action((ctx) => {
    const view = ctx.get(editorViewCtx);
    const range = linkedRange(ctx);
    if (range) {
      view.dispatch(view.state.tr.removeMark(range.from, range.to, linkSchema.type(ctx)));
    }
    view.focus();
  });
}

/** The nearest node around `$pos` of one of these types, or null. */
function findParent($pos, types) {
  for (let d = $pos.depth; d > 0; d--) {
    if (types.includes($pos.node(d).type)) return $pos.node(d);
  }
  return null;
}
