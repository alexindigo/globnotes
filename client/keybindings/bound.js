// SPDX-License-Identifier: LGPL-3.0-only

/** What the active layer binds, and which of it a keydown means. The page's
 * dispatcher and both editors ask boundShortcut, so one key has one answer. */

import { computed } from "vue";

// Cycle note: commands.js reads the bindings; both sides use the imports
// inside functions only, never at module-evaluation time.
import { hasCommand } from "../commands.js";
import { isMac, isRecordedByKey, platformKey, pressedShortcuts, shortcutName } from "./keys.js";
import { ACTIONS } from "./layers.js";
import { effectiveBindings } from "./store.js";

/** Every key of the active layer, an alias as its own entry. `owner` is "app",
 * "editor" or "plugin". A command of a plugin that is not there is left out. */
export function boundKeys() {
  const keys = [];
  for (const [action, binding] of Object.entries(effectiveBindings())) {
    const owner = action.startsWith("plugin:")
      ? hasCommand(action) && "plugin"
      : ACTIONS[action]?.binding;
    if (!owner) continue;
    for (const spelled of [binding, binding.alias].filter(Boolean)) {
      keys.push({ action, key: platformKey(spelled), owner, binding });
    }
  }
  return keys;
}

/** The entries of boundKeys by shortcut, made again only when a binding or a
 * plugin's command changes, not on every key. When two actions have the same
 * key, the later one has it. */
const shortcuts = () =>
  computed(() => new Map(boundKeys().map((entry, order) => [shortcutName(entry.key), { ...entry, order }])));
const macShortcuts = shortcuts(), otherShortcuts = shortcuts();

/** The entry of boundKeys that a keydown means, or undefined. `byCharacter`
 * tells the match on the character from the one on the key. The character goes
 * first, but where Settings has recorded the same press both ways, the later
 * entry has it. */
export function boundShortcut(event) {
  const bound = (isMac() ? macShortcuts : otherShortcuts).value;
  const found = pressedShortcuts(event)
    .map((pressed, index) => bound.has(pressed) && { ...bound.get(pressed), byCharacter: index === 0 })
    .filter(Boolean);
  if (isRecordedByKey(event)) found.sort((a, b) => b.order - a.order);
  return found[0];
}
