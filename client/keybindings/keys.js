// SPDX-License-Identifier: LGPL-3.0-only

/** Key notation helpers.
 *
 * Layer data spells keys per-platform with explicit modifiers:
 * `{ mac: "Cmd+S", other: "Ctrl+S" }` — "Cmd"/"Ctrl" always mean the
 * literal platform keys, never Super/Win. Bindings that intentionally use
 * literal Ctrl on macOS too (the cross-layer Ctrl+Alt+N/H constants)
 * simply say "Ctrl" in `mac` as well.
 *
 * Converters translate a resolved platform key into the notation each
 * binding mechanism expects:
 * - Mousetrap: lowercase, "ctrl"/"alt"/"shift" modifier names, and "meta"
 *   for Cmd. Mousetrap ignores a modifier name it does not know, "cmd"
 *   included, and binds the bare key instead.
 * - CodeMirror 6: dash-separated, "Mod-" = Cmd on macOS / Ctrl elsewhere
 *   (the standard editor-keymap convention — never Super/Win).
 */

export function isMac() {
  if (typeof navigator === "undefined") return false;
  const platform = navigator.platform ?? navigator.userAgent ?? "";
  return /Mac|iPhone|iPad/i.test(platform);
}

/** The key string for the current platform. */
export function platformKey(binding) {
  return isMac() ? binding.mac : binding.other;
}

const MOUSETRAP_MODIFIERS = new Map([
  ["ctrl", "ctrl"],
  ["cmd", "meta"],
  ["alt", "alt"],
  ["shift", "shift"],
]);

/** A key's modifiers under their Mousetrap names, and the key itself, which
 * can be "+" ("Shift++"). Null when a modifier is not one of ours. */
function mousetrapParts(key) {
  const lower = key.toLowerCase();
  const split = lower.slice(0, -1).lastIndexOf("+");
  const modifiers = split < 0 ? [] : lower.slice(0, split).split("+")
    .map((name) => MOUSETRAP_MODIFIERS.get(name));
  if (modifiers.includes(undefined)) return null;
  return { modifiers, name: lower.slice(split + 1) };
}

/** Mousetrap sequence for a resolved key ("Cmd+S" → "meta+s"), or null for
 * a key with an unknown modifier, which must not be bound. */
export function toMousetrap(key) {
  const parts = mousetrapParts(key);
  return parts && [...parts.modifiers, parts.name].join("+");
}

/** Whether an app-level shortcut also works while typing in a form field or
 * an editor: only with Ctrl, Cmd or Alt. A key that is bare or only shifted
 * ("E", "Shift+E", "+") types text there. */
export function isGlobalKey(key) {
  const modifiers = mousetrapParts(key)?.modifiers ?? [];
  return modifiers.some((name) => name !== "shift");
}

/** CodeMirror 6 / ProseMirror key name for a resolved key ("Cmd+S" →
 * "Mod-s", "Ctrl+Shift+K" → "Ctrl-Shift-K"). A letter under Shift must
 * stay uppercase: both libraries build lookup keys from `event.key`,
 * which browsers report uppercase for shift+letter. */
export function toCm6(key) {
  const parts = key.split("+");
  const last = parts[parts.length - 1];
  const shifted = parts.includes("Shift");
  return parts
    .map((part, i) => {
      if (part === "Cmd") return "Mod";
      if (part === "Shift" || part === "Alt" || part === "Ctrl") return part;
      if (i === parts.length - 1 && part.length === 1) {
        return shifted ? part.toUpperCase() : part.toLowerCase();
      }
      return part;
    })
    .join("-");
}
