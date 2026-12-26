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
 * - CodeMirror 6 / ProseMirror: dash-separated, and "Meta" for Cmd, which is
 *   Cmd on macOS and the Windows/Super key elsewhere. Their "Mod" is Ctrl
 *   there, and they refuse a whole keymap over a modifier they do not know.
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

const MODIFIERS = new Map([
  ["ctrl", { mousetrap: "ctrl", editor: "Ctrl" }],
  ["cmd", { mousetrap: "meta", editor: "Meta" }],
  ["alt", { mousetrap: "alt", editor: "Alt" }],
  ["shift", { mousetrap: "shift", editor: "Shift" }],
]);
const SHIFT = MODIFIERS.get("shift");

/** A key's modifiers and the key itself, which can be "+" ("Shift++"). Null
 * when a modifier is not one of ours. */
function keyParts(key) {
  const split = key.slice(0, -1).lastIndexOf("+");
  const modifiers = split < 0 ? [] : key.slice(0, split).split("+")
    .map((name) => MODIFIERS.get(name.toLowerCase()));
  if (modifiers.includes(undefined)) return null;
  return { modifiers, name: key.slice(split + 1) };
}

/** Mousetrap sequence for a resolved key ("Cmd+S" → "meta+s"), or null for
 * a key with an unknown modifier, which must not be bound. */
export function toMousetrap(key) {
  const parts = keyParts(key);
  return parts &&
    [...parts.modifiers.map(({ mousetrap }) => mousetrap), parts.name.toLowerCase()]
      .join("+");
}

/** Whether an app-level shortcut also works while typing in a form field or
 * an editor: only with Ctrl, Cmd or Alt. A key that is bare or only shifted
 * ("E", "Shift+E", "+") types text there. */
export function isGlobalKey(key) {
  const modifiers = keyParts(key)?.modifiers ?? [];
  return modifiers.some((modifier) => modifier !== SHIFT);
}

/** CodeMirror 6 / ProseMirror key name for a resolved key ("Cmd+S" →
 * "Meta-s", "Ctrl+Shift+K" → "Ctrl-Shift-K"), or null for a key with an
 * unknown modifier, which must not be bound. A letter under Shift must
 * stay uppercase: both libraries build lookup keys from `event.key`,
 * which browsers report uppercase for shift+letter. "+" is named without
 * Shift: CodeMirror looks up the character that Shift made on its own. */
export function toCm6(key) {
  const parts = keyParts(key);
  if (!parts) return null;
  const { modifiers, name } = parts;
  const shifted = modifiers.includes(SHIFT);
  const named = name === "+"
    ? modifiers.filter((modifier) => modifier !== SHIFT)
    : modifiers;
  const character = shifted ? name.toUpperCase() : name.toLowerCase();
  return [
    ...named.map(({ editor }) => editor),
    name.length === 1 ? character : name,
  ].join("-");
}
