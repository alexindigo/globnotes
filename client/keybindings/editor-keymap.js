// SPDX-License-Identifier: LGPL-3.0-only

/** Editor keymap injection: builds the mounted editor's keymap from the
 * active keybinding layer. Both builders resolve the layer's
 * binding:"editor" actions and publish them on the editor action channel,
 * and shadow global app-level shortcuts so editor-internal defaults
 * (CM6's Mod-Enter insertBlankLine / Mod-I selectParentSyntax, Milkdown's
 * Mod-E inline code) can't double-fire under a rebound key. Bare and shifted
 * keys are never shadowed, so typing still works. A key whose action the
 * editor cannot do is not claimed at all: it stays with the editor's defaults
 * or the browser (the rich editor has no find of its own, so Mod-F is the
 * browser's).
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
import { keymap as pmKeymap } from "prosemirror-keymap";

import { TOPICS } from "../bus/topics.js";
import { dispatchAction } from "./dispatcher.js";
import { ACTIONS } from "./layers.js";
import { isGlobalKey, platformKey, toCm6, toProseMirror } from "./keys.js";
import { effectiveBindings } from "./store.js";
import { isActionAvailable } from "../modalState.js";
import { sourceActionMap } from "../sourceEditorActions.js";
import { wysiwygCommandMap } from "../wysiwygEditorActions.js";

/** Editor actions that noteController does, whichever editor is mounted. */
export const SESSION_ACTIONS = new Set([
  TOPICS.EDITOR_SAVE,
  TOPICS.EDITOR_SAVE_CLOSE,
  TOPICS.EDITOR_EXIT_EDIT,
]);

const canDo = (action, editorActions) =>
  SESSION_ACTIONS.has(action) || action in editorActions;

/** Whether a key still means what it did when the editor's keymap was built:
 * a plugin's command can arrive later and take the key. */
const stillBound = (action, key) =>
  editorBoundKeys().some((bound) =>
    bound.action === action && bound.key === key
  );

/** Every key of the active layer that the editors have to know. */
export function editorBoundKeys() {
  const keys = [];
  for (const [action, binding] of Object.entries(effectiveBindings())) {
    const meta = ACTIONS[action];
    if (!meta) continue;
    const keyList = [platformKey(binding)];
    if (binding.alias) keyList.push(platformKey(binding.alias));
    for (const key of keyList) {
      keys.push({ action, key, binding: meta.binding });
    }
  }
  return keys;
}

/** CM6 keymap extension for the active layer. */
export function cm6LayerKeymap() {
  const bindings = [];
  for (const { action, key, binding } of editorBoundKeys()) {
    // Escape is owned by the built-in handler below (collapse-first
    // ordering), so the data binding for exit-edit is not re-added.
    if (action === TOPICS.EDITOR_EXIT_EDIT) continue;
    if (binding === "editor") {
      if (!canDo(action, sourceActionMap)) continue;
      const run = () => {
        if (!stillBound(action, key)) return false;
        if (!isActionAvailable(action)) return true;
        dispatchAction(action);
        return true;
      };
      for (const name of toCm6(key)) bindings.push({ key: name, run });
    } else if (binding === "app" && isGlobalKey(key)) {
      for (const name of toCm6(key)) bindings.push({ key: name, run: () => true });
    }
  }
  bindings.push({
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
  });
  return keymap.of(bindings);
}

/** ProseMirror keymap plugin for the active layer (Milkdown). Prepend it
 * to prosePluginsCtx so it takes precedence over the preset keymaps. */
export function milkdownLayerKeymap() {
  const bindings = {};
  for (const { action, key, binding } of editorBoundKeys()) {
    // Escape is owned by the built-in handler below (Milkdown has no
    // Escape default, so Esc always exits).
    if (action === TOPICS.EDITOR_EXIT_EDIT) continue;
    if (binding === "editor") {
      if (!canDo(action, wysiwygCommandMap)) continue;
      const run = () => {
        if (!stillBound(action, key)) return false;
        if (!isActionAvailable(action)) return true;
        dispatchAction(action);
        return true;
      };
      for (const name of toProseMirror(key)) bindings[name] = run;
    } else if (binding === "app" && isGlobalKey(key)) {
      for (const name of toProseMirror(key)) bindings[name] = () => true;
    }
  }
  bindings["Escape"] = () => {
    if (!isActionAvailable(TOPICS.EDITOR_EXIT_EDIT)) return true;
    dispatchAction(TOPICS.EDITOR_EXIT_EDIT);
    return true;
  };
  return pmKeymap(bindings);
}
