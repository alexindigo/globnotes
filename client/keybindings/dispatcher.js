// SPDX-License-Identifier: LGPL-3.0-only

/** Keybinding dispatcher.
 *
 * Translates raw key events into bus actions per the active keybinding
 * layer. Layers are pure data (layers.js) — nothing here imports an
 * editor. Two input paths feed the same dispatchAction choke point:
 *
 * - App-level actions ("binding: app" in ACTIONS) are bound here via
 *   Mousetrap from the active layer, rebound on every layer change.
 *   isGlobalKey (keys.js) decides which ones bind globally, so that they
 *   work inside form fields and editors; the others bind normally and never
 *   fire while typing.
 * - Editor-internal actions ("binding: editor") are injected into the
 *   mounted editor's keymap (CM6 compartment / Milkdown keymap), which
 *   publish editor:* actions on the bus.
 *
 * dispatchAction is the integration point for future input sources
 * (command palette, macros, plugins): they publish the same topics
 * without touching the editors.
 */

import Mousetrap from "./mousetrap.js";

import { publish, subscribe, TOPICS } from "../bus/index.js";
// Cycle note: commands.js imports dispatchAction from here; both sides use
// the imports inside functions only, never at module-evaluation time.
import { commandRegistry, hasCommand, runCommand } from "../commands.js";
import { watch } from "vue";
import { isActionAvailable } from "../modalState.js";
import { ACTIONS } from "./layers.js";
import { isGlobalKey, platformKey, toMousetrap } from "./keys.js";
import { effectiveBindings } from "./store.js";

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

function mousetrapHandler(action, binding) {
  return () => {
    dispatchAction(resolveAction(binding, action));
    return false;
  };
}

/** Bind one app-level or plugin shortcut. */
function bindShortcut(action, key, handler) {
  const sequence = toMousetrap(key);
  if (sequence === null) {
    console.error(
      `Shortcut "${key}" for ${action} has an unknown modifier and is not used.`,
    );
  } else if (isGlobalKey(key)) {
    Mousetrap.bindGlobal(sequence, handler);
  } else {
    Mousetrap.bind(sequence, handler);
  }
}

let initialized = false;

/** Bind the active layer's app-level actions via Mousetrap and rebind on
 * every layer change. Idempotent; called once from App.vue. */
export function initDispatcher() {
  if (initialized) return;
  initialized = true;
  rebindDispatcher();
  subscribe(TOPICS.KEYBINDINGS_CHANGE, rebindDispatcher);
  watch(commandRegistry, rebindDispatcher);
}

/** Rebind all app-level actions from the currently active layer. Plugin
 * command mappings (user-remapped `plugin:*` ids) bind through the same
 * handler path; dormant mappings for disabled owners simply don't bind. */
export function rebindDispatcher() {
  Mousetrap.reset();
  const bindings = effectiveBindings();
  for (const [action, binding] of Object.entries(bindings)) {
    if (action.startsWith("plugin:")) {
      if (!hasCommand(action)) continue;
      const handler = () => {
        runCommand(action, {}).catch((error) => {
          console.error(`command '${action}' failed`, error);
        });
        return false;
      };
      bindShortcut(action, platformKey(binding), handler);
      continue;
    }
    const meta = ACTIONS[action];
    if (!meta || meta.binding !== "app") continue;
    const keys = [platformKey(binding)];
    if (binding.alias) keys.push(platformKey(binding.alias));
    for (const key of keys) {
      bindShortcut(action, key, mousetrapHandler(action, binding));
    }
  }
}
