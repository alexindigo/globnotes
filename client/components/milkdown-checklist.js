// SPDX-License-Identifier: LGPL-3.0-only

/** Checklist toggle for the rich editor, as a ProseMirror command.
 * Gives the same Markdown as the source editor's toggleChecklist
 * (keybindings/source-actions.js): a "line" is a paragraph or heading the
 * selection touches, and every line toggles on its own. */

/** Toggle every selected line in one transaction. Returns false, and
 * changes nothing, when no selected line can be a checklist item. */
export function toggleChecklist(state, dispatch) {
  const { tr } = state;
  // Last line first, so the positions of the lines still to do stay valid.
  for (const pos of selectedLines(state).reverse()) toggleLine(tr, pos);
  if (!tr.docChanged) return false;
  dispatch?.(tr);
  return true;
}

/** Start of the text of each paragraph and heading the selection touches. */
function selectedLines({ doc, schema, selection }) {
  const { paragraph, heading } = schema.nodes;
  const lines = new Set();
  for (const { $from, $to } of selection.ranges) {
    doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
      if (node.type === paragraph || node.type === heading) lines.add(pos + 1);
    });
  }
  return [...lines];
}

function toggleLine(tr, pos) {
  const { list_item, ordered_list } = tr.doc.type.schema.nodes;
  const $line = tr.doc.resolve(pos);
  const depth = $line.depth - 1;
  const item = $line.node(depth);
  // Only its first paragraph is a list item's own line.
  if (item.type !== list_item || $line.index(depth) > 0) {
    wrapInChecklist(tr, $line);
  } else if (
    item.attrs.checked === null && $line.node(depth - 1).type === ordered_list
  ) {
    orderedItemToChecklist(tr, tr.doc.resolve($line.before(depth)));
  } else {
    // Plain and checked items become unchecked, unchecked ones checked.
    tr.setNodeMarkup($line.before(depth), null, {
      ...item.attrs,
      checked: item.attrs.checked === false,
    });
  }
}

/** Turn a paragraph or heading into a checklist item, outside any quote. */
function wrapInChecklist(tr, $line) {
  const { blockquote, bullet_list, list_item, paragraph } =
    tr.doc.type.schema.nodes;
  let depth = $line.depth - 1;
  while ($line.node(depth).type === blockquote) depth--;
  const index = $line.index(depth);
  // A table cell, for one, holds no lists.
  if (!$line.node(depth).canReplaceWith(index, index + 1, bullet_list)) return;

  let pos = $line.pos;
  if (depth < $line.depth - 1) {
    const done = tr.steps.length;
    tr.lift($line.blockRange(), depth);
    pos = tr.mapping.slice(done).map(pos);
  }
  const start = pos - 1;
  if ($line.parent.type !== paragraph) tr.setNodeMarkup(start, paragraph);
  tr.wrap(tr.doc.resolve(pos).blockRange(), [
    { type: bullet_list, attrs: { spread: false } },
    { type: list_item, attrs: { spread: false, checked: false } },
  ]);
  joinAdjacentLists(tr, start, true);
}

/** Move an ordered item into a bullet checklist of its own, splitting the
 * ordered list around it. The items after it keep their numbers. */
function orderedItemToChecklist(tr, $item) {
  const { bullet_list, list_item } = tr.doc.type.schema.nodes;
  const list = $item.parent, item = $item.nodeAfter, index = $item.index();
  if (index < list.childCount - 1) {
    const order = list.attrs.order + index + 1;
    tr.split($item.pos + item.nodeSize, 1, [
      { type: list.type, attrs: { ...list.attrs, order } },
    ]);
  }
  let pos = $item.pos;
  if (index > 0) {
    tr.split(pos);
    pos += 2;
  }
  // The label and list type must be a bullet's: Milkdown's list-order plugin
  // turns a bullet list whose first item says "ordered" back into one.
  const { label, listType } = list_item.create(null, item.content).attrs;
  tr.setNodeMarkup(pos, null, { ...item.attrs, label, listType, checked: false });
  tr.setNodeMarkup(pos - 1, bullet_list, { spread: list.attrs.spread });
  joinAdjacentLists(tr, pos - 1, false);
}

/** Join the bullet list at `pos` with the bullet lists right before and
 * after it, which Markdown would read as one list anyway. `apart` says a
 * blank line separates them: it stays (a loose list) unless selected. */
function joinAdjacentLists(tr, pos, apart) {
  const { bullet_list } = tr.doc.type.schema.nodes;
  const end = pos + tr.doc.nodeAt(pos).nodeSize;
  for (const boundary of [end, pos]) {
    const { nodeBefore, nodeAfter } = tr.doc.resolve(boundary);
    if (nodeBefore?.type !== bullet_list || nodeAfter?.type !== bullet_list) {
      continue;
    }
    const { from, to } = tr.selection;
    const selected = from < boundary && boundary < to;
    const spread = nodeBefore.attrs.spread || nodeAfter.attrs.spread ||
      (apart && !selected);
    tr.join(boundary);
    tr.setNodeMarkup(boundary - nodeBefore.nodeSize, null, {
      ...nodeBefore.attrs,
      spread,
    });
  }
}
