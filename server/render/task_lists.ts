// SPDX-License-Identifier: LGPL-3.0-only
import type MarkdownIt from "markdown-it";

/** The state and the text of a list item that starts with a task marker, or
 * null for any other item. A marker alone, with no text, is not a task. */
export function parseTask(
  content: string,
): { checked: boolean; text: string } | null {
  const match = content.match(/^\[([ \t\nxX])\]\s+(?=\S)/);
  if (!match) return null;
  return {
    checked: match[1].toLowerCase() === "x",
    text: content.slice(match[0].length),
  };
}

/** Render `- [ ] task` and `- [x] task` items with a disabled checkbox. The
 * checkbox is a token of its own, so a plugin that rewrites the item's text
 * leaves it in place. */
export function installTaskLists(md: MarkdownIt): void {
  md.core.ruler.after("block", "task_lists", (state) => {
    const { tokens } = state;
    for (let i = tokens.length - 1; i >= 2; i--) {
      if (
        tokens[i].type !== "inline" ||
        tokens[i - 1].type !== "paragraph_open" ||
        tokens[i - 2].type !== "list_item_open"
      ) continue;
      const task = parseTask(tokens[i].content);
      if (!task) continue;
      tokens[i].content = task.text;
      tokens[i - 2].attrJoin("class", "task-list-item");
      const checkbox = new state.Token("task_checkbox", "input", 0);
      checkbox.attrs = [
        ["class", "task-list-checkbox"],
        ["type", "checkbox"],
        ["disabled", ""],
      ];
      if (task.checked) checkbox.attrs.push(["checked", ""]);
      tokens.splice(i, 0, checkbox);
    }
  });
}
