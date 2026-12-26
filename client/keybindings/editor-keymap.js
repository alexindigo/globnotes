// SPDX-License-Identifier: LGPL-3.0-only

/** Editor keymap injection: hands the mounted editor's keydowns to the active
 * keybinding layer (bound.js). Both editors publish the layer's
 * binding:"editor" actions on the editor action channel, and shadow global
 * app-level shortcuts so editor-internal defaults (CM6's Mod-Enter
 * insertBlankLine / Mod-I selectParentSyntax, Milkdown's Mod-E inline code)
 * can't double-fire under a rebound key. Keys that type (worksInTextInput in
 * keys.js) are never shadowed. A key whose action the editor cannot do is not
 * claimed at all: it stays with the editor's defaults or the browser (the rich
 * editor has no find of its own, so Mod-F is the browser's).
 *
 * Latent-conflict fixes baked in here (see the keybinding-layers plan):
 * - Mod-Enter precedence: the layer keymap is placed before the default
 *   keymap, so the layer's editor:save binding wins over insertBlankLine.
 * - Mod-I: the layer's italic binding precedes selectParentSyntax.
 * - Esc ordering: CM6 collapses a multi-cursor selection first and only
 *   publishes editor:exit-edit once the selection is already simple;
 *   Milkdown has no Escape default, so Esc always exits.
 */

import { simplifySelection } from "@codemirror/commands";
import { closeSearchPanel } from "@codemirror/search";
import { keymap } from "@codemirror/view";
import { Plugin } from "prosemirror-state";

import { TOPICS } from "../bus/topics.js";
import { dispatchAction } from "./dispatcher.js";
import { boundShortcut } from "./bound.js";
import { worksInTextInput } from "./keys.js";
import { isActionAvailable } from "../modalState.js";
import { sourceActionMap } from "../sourceEditorActions.js";
import { wysiwygCommandMap } from "../wysiwygEditorActions.js";

/** Editor actions that noteController does, whichever editor is mounted. */
export const SESSION_ACTIONS = new Set([
  TOPICS.EDITOR_SAVE,
  TOPICS.EDITOR_SAVE_CLOSE,
  TOPICS.EDITOR_EXIT_EDIT,
]);

/** Do what the active layer binds to a keydown in an editor that has these
 * actions. False leaves the key to the editor. With `optionTypes`, Option+S on
 * a Mac is its character there, not VS Code-lite's Alt+S. */
function claimKey(event, editorActions, { optionTypes = false } = {}) {
  const bound = boundShortcut(event);
  if (!bound || isPlainEscape(event)) return false;
  const { action, owner, byCharacter } = bound;
  if (optionTypes && !byCharacter && !worksInTextInput(event)) return false;
  if (owner !== "editor") return owner === "app" && worksInTextInput(event);
  if (!SESSION_ACTIONS.has(action) && !(action in editorActions)) return false;
  dispatchAction(action);
  return true;
}

/** Escape alone is owned by the editors' own handlers below. */
const isPlainEscape = ({ key, ctrlKey, metaKey, altKey, shiftKey }) =>
  key === "Escape" && !ctrlKey && !metaKey && !altKey && !shiftKey;

/** CM6 keymap extension for the active layer. */
export function cm6LayerKeymap() {
  return keymap.of([{
    any: (_view, event) => claimKey(event, sourceActionMap, { optionTypes: true }),
  }, {
    key: "Escape",
    run: (view) => {
      if (!isActionAvailable(TOPICS.EDITOR_EXIT_EDIT)) return true;
      // The find panel owns Esc first (close it, stay in edit), then a
      // multi-cursor selection collapses, then we exit edit.
      if (closeSearchPanel(view)) return true;
      if (view.state.selection.ranges.length > 1) {
        simplifySelection(view);
        return true;
      }
      dispatchAction(TOPICS.EDITOR_EXIT_EDIT);
      return true;
    },
  }]);
}

/** ProseMirror keymap plugin for the active layer (Milkdown). Prepend it
 * to prosePluginsCtx so it takes precedence over the preset keymaps. */
export function milkdownLayerKeymap() {
  return new Plugin({
    props: {
      handleKeyDown(view, event) {
        // Milkdown has no Escape default, so Esc always exits.
        if (isPlainEscape(event)) {
          dispatchAction(TOPICS.EDITOR_EXIT_EDIT);
          return true;
        }
        return claimKey(event, wysiwygCommandMap);
      },
    },
  });
}
