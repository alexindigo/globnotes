// SPDX-License-Identifier: LGPL-3.0-only

/** How the rich editor writes Markdown, where that differs from Milkdown. */

import { defaultHandlers } from "mdast-util-to-markdown";

/** A list item with its tick. The task-list extension adds a tick after "1."
 * but not after "1)", which is how an ordered list is written right after
 * another one, so those ticks were lost. */
function listItem(node, parent, state, info) {
  if (typeof node.checked !== "boolean" || node.children[0]?.type !== "paragraph") {
    return defaultHandlers.listItem(node, parent, state, info);
  }
  const tick = `[${node.checked ? "x" : " "}] `;
  const tracker = state.createTracker(info);
  tracker.move(tick);
  return defaultHandlers.listItem(node, parent, state, { ...info, ...tracker.current() })
    .replace(/^(?:[*+-]|\d+[.)])(?:[\r\n]| {1,3})/, (marker) => marker + tick);
}

/** Options for Milkdown's Markdown writer, on top of its own. */
export const withListTicks = (options) => ({
  ...options,
  handlers: { ...options.handlers, listItem },
});
