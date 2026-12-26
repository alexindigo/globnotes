// SPDX-License-Identifier: LGPL-3.0-only

/** Keybinding dispatcher.
 *
 * Translates raw key events into bus actions per the active keybinding
 * layer. Layers are pure data (layers.js) — nothing here imports an
 * editor. Two input paths feed the same dispatchAction choke point:
 *
 * - App-level actions ("binding: app" in ACTIONS) and plugin commands run
 *   from one keydown listener on the document. worksInTextInput (keys.js)
 *   decides which presses also count inside form fields and editors; the
 *   others never fire while typing.
 * - Editor-internal actions ("binding: editor") are injected into the
 *   mounted editor's keymap (CM6 compartment / Milkdown keymap), which
 *   publish editor:* actions on the bus.
 *
 * dispatchAction is the integration point for future input sources
 * (command palette, macros, plugins): they publish the same topics
 * without touching the editors.
 */

import { publish, subscribe, TOPICS } from "../bus/index.js";
// Cycle note: commands.js imports dispatchAction from here; both sides use
// the imports inside functions only, never at module-evaluation time.
import { commandRegistry, runCommand } from "../commands.js";
import { watch } from "vue";
import { isActionAvailable } from "../modalState.js";
import { boundKeys, boundShortcut } from "./bound.js";
import { shortcutName, worksInTextInput } from "./keys.js";

/** Publish an action on the bus. Every input source funnels through here. */
export function dispatchAction(action, payload) {
  if (!isActionAvailable(action)) return false;
  publish(action, payload);
  return true;
}

/** Resolve one keydown to the action it publishes. Smart bindings
 * (context: "selection") fire the primary action only when the editor
 * selection is non-empty, else the fallback — Notion's Mod+K lives here:
 * link with a selection, switcher without. */
export function resolveAction(binding, action, selection) {
  if (binding?.context === "selection" && binding.fallback) {
    const sel = selection ?? window.getSelection();
    if (!sel || sel.isCollapsed) return binding.fallback;
  }
  return action;
}

/** Whether the key goes to a form field or an editor. The event's own target is
 * the shadow host for a field inside a shadow root. */
function isInTextInput(event) {
  const element = event.composedPath()[0];
  return ["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName) ||
    !!element.isContentEditable;
}

/** Run the app action or plugin command that a keydown means, if any. */
function onKeydown(event) {
  // The key belongs to the text that an input method is composing.
  if (event.isComposing) return;
  const bound = boundShortcut(event);
  if (!bound || bound.owner === "editor") return;
  if (isInTextInput(event) && !worksInTextInput(event)) return;
  event.preventDefault();
  event.stopPropagation();
  const { action, binding, owner } = bound;
  if (owner === "app") {
    dispatchAction(resolveAction(binding, action));
    return;
  }
  runCommand(action, {}).catch((error) => {
    console.error(`command '${action}' failed`, error);
  });
}

/** Name the shortcuts that no key can mean, whenever the bindings change. */
function reportUnknownModifiers() {
  for (const { action, key, owner } of boundKeys()) {
    if (owner !== "editor" && shortcutName(key) === null) {
      console.error(
        `Shortcut "${key}" for ${action} has an unknown modifier and is not used.`,
      );
    }
  }
}

let initialized = false;

/** Listen for shortcuts. Every press is looked up in the current bindings, so a
 * change needs no rebinding. Idempotent; called once from App.vue. */
export function initDispatcher() {
  if (initialized) return;
  initialized = true;
  document.addEventListener("keydown", onKeydown);
  reportUnknownModifiers();
  subscribe(TOPICS.KEYBINDINGS_CHANGE, reportUnknownModifiers);
  watch(commandRegistry, reportUnknownModifiers);
}
