// SPDX-License-Identifier: LGPL-3.0-only

/** List, quote and code block commands for the rich editor's toolbar, as
 * ProseMirror commands, and what the toolbar can offer. A "line" is a paragraph or heading that the selection touches. Each command
 * makes one transaction, so one undo takes it back. */

import { EditorState, TextSelection } from "prosemirror-state";

/** Start of the text of each paragraph and heading the selection touches. */
export function selectedLines({ doc, schema, selection }) {
  const { paragraph, heading } = schema.nodes;
  return selectedBlocks({ doc, selection }, (node) =>
    node.type === paragraph || node.type === heading);
}

/** Start of the content of each touched node that `wanted` accepts. */
function selectedBlocks({ doc, selection }, wanted) {
  const found = new Set();
  for (const { $from, $to } of selection.ranges) {
    doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
      if (wanted(node)) found.add(pos + 1);
    });
  }
  return [...found];
}

/** Depth of the innermost node around `$pos` that `wanted` accepts, or 0. */
function innermostDepth($pos, wanted) {
  let depth = $pos.depth;
  while (depth > 0 && !wanted($pos.node(depth))) depth--;
  return depth;
}

/** What an item stores about the kind of list it is in. Milkdown's list-order
 * plugin turns a bullet list whose first item says "ordered" into an ordered
 * one, and numbers the labels itself. */
export function itemAttrs(list) {
  return list === list.schema.nodes.bullet_list
    ? { label: "•", listType: "bullet" }
    : { label: "1.", listType: "ordered" };
}

/** Bullet or ordered list, for all selected lines. When all of them are in
 * such a list already, their items leave it. Otherwise a list of the other
 * kind changes its kind, and a line outside any list becomes an item.
 * `liftItem` is the editor's own command that moves one item out. */
export function toggleList(list, liftItem) {
  return (state, dispatch) => {
    const { tr } = state;
    const lines = selectedLines(state);
    const listAt = (pos) => {
      const $line = tr.doc.resolve(pos);
      const depth = innermostDepth($line, isList);
      return depth ? { type: $line.node(depth).type, pos: $line.before(depth), item: $line.before(depth + 1) } : null;
    };
    if (lines.length && lines.every((pos) => listAt(pos)?.type === list)) {
      liftItems(tr, lines.map((pos) => listAt(pos).item), liftItem);
    } else {
      // Last line first, so the positions of the lines still to do stay valid.
      for (const pos of lines.reverse()) {
        const current = listAt(pos);
        if (!current) wrapLine(tr, pos, list, {});
        else if (current.type !== list) switchList(tr, current.pos, list);
      }
    }
    if (!tr.docChanged) return false;
    dispatch?.(tr);
    return true;
  };
}

const isList = ({ type }) =>
  type === type.schema.nodes.bullet_list || type === type.schema.nodes.ordered_list;

/** Turn the paragraph or heading at `pos` into an item of a new list, and
 * join that with the lists of its kind right before and after it. */
export function wrapLine(tr, pos, list, attrs) {
  const { list_item, paragraph } = list.schema.nodes;
  const $line = tr.doc.resolve(pos);
  const index = $line.index($line.depth - 1);
  // A table cell, for one, holds no lists.
  if (!$line.node($line.depth - 1).canReplaceWith(index, index + 1, list)) return;
  const start = pos - 1;
  // An item starts with a paragraph.
  if ($line.parent.type !== paragraph) tr.setNodeMarkup(start, paragraph);
  tr.wrap(tr.doc.resolve(pos).blockRange(), [
    { type: list, attrs: { spread: false } },
    { type: list_item, attrs: { spread: false, ...itemAttrs(list), ...attrs } },
  ]);
  joinAdjacentLists(tr, start);
}

/** Change the kind of the list at `pos`. Its items keep their ticks, and the
 * lists nested in them their kind. */
function switchList(tr, pos, list) {
  const node = tr.doc.nodeAt(pos);
  tr.setNodeMarkup(pos, list, { spread: node.attrs.spread });
  node.forEach((item, offset) => {
    tr.setNodeMarkup(pos + 1 + offset, null, { ...item.attrs, ...itemAttrs(list) });
  });
  joinAdjacentLists(tr, pos);
}

/** Move the items at these positions out of their list. */
function liftItems(tr, positions, liftItem) {
  const items = [...new Set(positions)];
  const inside = (pos, outer) => outer < pos && pos < outer + tr.doc.nodeAt(outer).nodeSize;
  // An item takes its nested items along.
  const outermost = items.filter((pos) => !items.some((outer) => inside(pos, outer)));
  for (const pos of outermost.reverse()) liftOneItem(tr, pos, liftItem);
}

function liftOneItem(tr, pos, liftItem) {
  const $item = tr.doc.resolve(pos);
  const list = $item.parent, index = $item.index(), end = pos + $item.nodeAfter.nodeSize;
  const outer = $item.node($item.depth - 1).type === $item.nodeAfter.type
    ? $item.node($item.depth - 2).type
    : null;
  const done = tr.steps.length;
  const inItem = pos + 2;
  liftItem(
    EditorState.create({ doc: tr.doc, selection: TextSelection.create(tr.doc, inItem) }),
    (lift) => { for (const step of lift.steps) tr.step(step); },
  );
  if (tr.steps.length === done) return;
  const mapping = tr.mapping.slice(done);
  if (outer) {
    // Now an item of the outer list, which can be of the other kind.
    const $lifted = tr.doc.resolve(mapping.map(inItem));
    const lifted = $lifted.before($lifted.depth - 1);
    const item = tr.doc.nodeAt(lifted);
    tr.setNodeMarkup(lifted, null, { ...item.attrs, ...itemAttrs(outer) });
    if (index < list.childCount - 1) {
      // The items after it are now a list in it. That starts at 1: Markdown
      // takes another number right below a line for text.
      const rest = lifted + item.nodeSize - 1 - item.lastChild.nodeSize;
      if ("order" in list.attrs) tr.setNodeMarkup(rest, null, { ...list.attrs, order: 1 });
      joinListsAt(tr, rest);
    }
  } else if (index < list.childCount - 1) {
    const rest = mapping.map(end) - 1;
    // The items after it keep their numbers.
    if ("order" in list.attrs) {
      tr.setNodeMarkup(rest, null, { ...list.attrs, order: list.attrs.order + index + 1 });
    }
    // A list that was nested in the item can now be right before them.
    joinListsAt(tr, rest);
  }
}

/** Join the list at `pos` with the lists of its kind right before and after
 * it. */
export function joinAdjacentLists(tr, pos) {
  joinListsAt(tr, pos + tr.doc.nodeAt(pos).nodeSize);
  joinListsAt(tr, pos);
}

/** Join two lists of one kind that meet at `pos`, unless that changes a number
 * that the second one starts at. A list made from paragraphs is tight, so the
 * one already there sets the spacing; between a tight and a loose list, loose
 * wins. */
function joinListsAt(tr, pos) {
  const { nodeBefore, nodeAfter } = tr.doc.resolve(pos);
  if (!nodeBefore || nodeBefore.type !== nodeAfter?.type || !isList(nodeBefore)) return;
  const start = nodeAfter.attrs.order ?? 1;
  if (start !== 1 && start !== nodeBefore.attrs.order + nodeBefore.childCount) return;
  const spread = nodeBefore.attrs.spread || nodeAfter.attrs.spread;
  tr.join(pos);
  tr.setNodeMarkup(pos - nodeBefore.nodeSize, null, { ...nodeBefore.attrs, spread });
}

/** Quote the selected blocks. When all of them are quoted already, the
 * innermost quote around each goes. Otherwise the quotes among them go first,
 * so that one quote holds everything. */
export function toggleQuote(state, dispatch) {
  const { tr, schema } = state;
  const { blockquote } = schema.nodes;
  const quotes = selectedBlocks(state, (node) => node.isTextblock).map((pos) => {
    const $block = tr.doc.resolve(pos);
    const depth = innermostDepth($block, ({ type }) => type === blockquote);
    return depth ? $block.before(depth) : null;
  });
  const quoted = [...new Set(quotes)].filter((pos) => pos !== null);
  for (const pos of quoted.sort((a, b) => b - a)) unwrapQuote(tr, pos);
  if (!quotes.length || quotes.includes(null)) {
    const range = tr.selection.$from.blockRange(tr.selection.$to);
    if (!range) return false;
    const { parent, startIndex, endIndex } = range;
    const blocks = parent.content.cut(
      range.start - range.$from.start(range.depth),
      range.end - range.$from.start(range.depth),
    );
    if (!parent.canReplaceWith(startIndex, endIndex, blockquote) || !blockquote.validContent(blocks)) return false;
    tr.wrap(range, [{ type: blockquote }]);
  }
  if (!tr.docChanged) return false;
  dispatch?.(tr);
  return true;
}

function unwrapQuote(tr, pos) {
  const { nodeSize } = tr.doc.nodeAt(pos);
  const range = tr.doc.resolve(pos + 1).blockRange(tr.doc.resolve(pos + nodeSize - 1));
  tr.lift(range, range.depth - 1);
  // Its content is now where the quote was, without the quote's two ends.
  joinListsAt(tr, pos + nodeSize - 2);
  joinListsAt(tr, pos);
}

/** Turn the selected blocks into code blocks. Code holds only text, so a line
 * break becomes one in the code, and anything else its Markdown. */
export function makeCodeBlock(code, markdownOf) {
  return (state, dispatch) => {
    const { tr } = state;
    const { hardbreak } = state.schema.nodes;
    for (const pos of selectedBlocks(state, (node) => node.isTextblock).reverse()) {
      if (!canBecome(tr.doc.resolve(pos), code)) continue;
      const inline = [];
      tr.doc.resolve(pos).parent.forEach((node, offset) => {
        if (!node.isText) inline.unshift([pos + offset, node]);
      });
      for (const [at, node] of inline) {
        const text = node.type === hardbreak ? "\n" : markdownOf(node);
        tr.replaceWith(at, at + node.nodeSize, text ? state.schema.text(text) : []);
      }
      tr.setBlockType(pos, pos, code);
    }
    if (!tr.docChanged) return false;
    dispatch?.(tr);
    return true;
  };
}

/** Whether a selected block is of this type or can become it. The first
 * paragraph of a list item, for one, can't become a heading. */
export function canSetBlock({ doc, selection }, type) {
  return selectedBlocks({ doc, selection }, (node) => node.isTextblock).some((pos) => {
    const $block = doc.resolve(pos);
    return $block.parent.type === type || canBecome($block, type);
  });
}

function canBecome($block, type) {
  const container = $block.node($block.depth - 1), index = $block.index($block.depth - 1);
  return $block.parent.type !== type && container.canReplaceWith(index, index + 1, type);
}
