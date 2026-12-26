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
const ALT = MODIFIERS.get("alt");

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

/** Whether an app-level shortcut also works in a form field or an editor. One
 * that is typing there does not: a key that is bare or only shifted ("E",
 * "Shift+E", "+"), and on a Mac also a character with Option ("Alt+L").
 *
 * AltGr needs no rule. Chromium and Firefox report a character typed with it
 * without Ctrl and Alt, on Windows too, so it never looks like "Ctrl+Alt+N".
 * Do not test for "AltGraph" instead: Firefox on a Mac reports that for every
 * Option key. */
export function isGlobalKey(key) {
  const { modifiers = [], name = "" } = keyParts(key) ?? {};
  const optionTypes = isMac() && name.length === 1;
  return modifiers.some((modifier) =>
    modifier !== SHIFT && !(modifier === ALT && optionTypes)
  );
}

const editorName = (modifiers, name) =>
  [...modifiers.map(({ editor }) => editor), name].join("-");

/** ProseMirror's names for a resolved key ("Cmd+S" → ["Meta-s"]), or none for
 * a key with an unknown modifier, which must not be bound. A letter under
 * Shift has two ("Ctrl-Shift-K", "Ctrl-Shift-k"): the library looks up the
 * character that the browser reports, and only with some modifiers and
 * platforms also the letter on the key. */
export function toProseMirror(key) {
  const parts = keyParts(key);
  if (!parts) return [];
  const { modifiers, name } = parts;
  if (name.length > 1) return [editorName(modifiers, name)];
  const cases = modifiers.includes(SHIFT)
    ? [name.toUpperCase(), name.toLowerCase()]
    : [name.toLowerCase()];
  return [...new Set(cases)].map((name) => editorName(modifiers, name));
}

/** CodeMirror 6's names for a resolved key: ProseMirror's, but a character
 * that Shift made ("+", "!") is looked up without Shift. Letters, digits and
 * the punctuation that needs no Shift are found by their key instead. */
export function toCm6(key) {
  const parts = keyParts(key);
  const madeByShift = parts?.modifiers.includes(SHIFT) &&
    parts.name.length === 1 && !/[a-z0-9 `\-=[\]\\;',./]/i.test(parts.name);
  if (!madeByShift) return toProseMirror(key);
  return [editorName(parts.modifiers.filter((modifier) => modifier !== SHIFT), parts.name)];
}
