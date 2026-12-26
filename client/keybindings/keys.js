// SPDX-License-Identifier: LGPL-3.0-only

/** Shortcut notation, and what a key event means in it.
 *
 * Layer data spells keys per-platform with explicit modifiers:
 * `{ mac: "Cmd+S", other: "Ctrl+S" }` — "Cmd"/"Ctrl" always mean the
 * literal platform keys, never Super/Win. Bindings that intentionally use
 * literal Ctrl on macOS too (the cross-layer Ctrl+Alt+N/H constants)
 * simply say "Ctrl" in `mac` as well.
 *
 * Settings records with the same functions that match a pressed key, so what
 * it shows is what runs. The page and both editors ask here (through
 * bound.js); none of them has its own idea of a key.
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

/** The modifiers, in the order in which a shortcut names them. */
const MODIFIERS = [["Ctrl", "ctrlKey"], ["Cmd", "metaKey"], ["Alt", "altKey"], ["Shift", "shiftKey"]];

/** One spelling for a shortcut: "shift+Ctrl+k" is "Ctrl+Shift+K". The key can
 * be "+" ("Shift++"). Null when a modifier is not one of ours. */
export function shortcutName(shortcut) {
  const split = shortcut.slice(0, -1).lastIndexOf("+");
  const held = split < 0 ? [] : shortcut.slice(0, split).toLowerCase().split("+");
  const names = MODIFIERS.map(([name]) => name);
  if (!held.every((modifier) => names.some((name) => name.toLowerCase() === modifier))) return null;
  return [...names.filter((name) => held.includes(name.toLowerCase())), shortcut.slice(split + 1).toUpperCase()]
    .join("+");
}

const heldModifiers = (event) =>
  MODIFIERS.filter(([, property]) => event[property]).map(([name]) => name);

const PUNCTUATION = {
  59: ";", 61: "=", 106: "*", 107: "+", 109: "-", 110: ".", 111: "/", 173: "-", 186: ";", 187: "=",
  188: ",", 189: "-", 190: ".", 191: "/", 192: "`", 219: "[", 220: "\\", 221: "]", 222: "'",
};

/** The letter, digit or sign on the key itself, whatever Shift, Option or a
 * non-Latin keyboard makes of it. */
function keyCap({ keyCode }) {
  if (keyCode >= 96 && keyCode <= 105) return String(keyCode - 96);
  if ((keyCode >= 48 && keyCode <= 57) || (keyCode >= 65 && keyCode <= 90)) {
    return String.fromCharCode(keyCode);
  }
  return PUNCTUATION[keyCode];
}

/** The shortcuts that a keydown can stand for, the best match first: by the
 * character, as Settings records it, then with Ctrl, Cmd or Alt also by the
 * key ("Ctrl+Shift+1" for "!", "Ctrl+S" on a Russian keyboard). */
export function pressedShortcuts(event) {
  // The browser's autofill sends a keydown without a key.
  if (!event.key) return [];
  const held = heldModifiers(event), cap = keyCap(event);
  const names = [[...held, event.key.toUpperCase()].join("+")];
  if (cap && (event.ctrlKey || event.metaKey || event.altKey)) names.push([...held, cap].join("+"));
  return [...new Set(names)];
}

/** Whether a shortcut works in a form field or an editor on this keydown. It
 * needs Ctrl, Cmd or Alt there, and on a Mac Option alone is typing when it
 * makes a character ("@") or a dead key.
 *
 * AltGr needs no rule. Chromium and Firefox report a character typed with it
 * without Ctrl and Alt, on Windows too, so it never looks like "Ctrl+Alt+N".
 * Do not test for "AltGraph" instead: Firefox on a Mac reports that for every
 * Option key. */
export function worksInTextInput({ key, ctrlKey, metaKey, altKey }) {
  const optionTypes = isMac() && (key.length === 1 || key === "Dead");
  return ctrlKey || metaKey || (altKey && !optionTypes);
}

const NAMED_KEYS = new Set([
  "Enter", "Tab", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft",
  "ArrowRight", "Home", "End", "PageUp", "PageDown",
]);

/** Whether Settings records the key and not its character: Option changes the
 * character also when Ctrl or Cmd keep it from being typed ("Ctrl+Alt+H").
 * Earlier versions recorded the character. */
export const isRecordedByKey = (event) =>
  isMac() && event.altKey && (event.ctrlKey || event.metaKey) && !!keyCap(event);

/** The shortcut that Settings stores for a keydown, or null for a key that
 * cannot be one. */
export function recordedShortcut(event) {
  const name = NAMED_KEYS.has(event.key) ? event.key
    : isRecordedByKey(event) ? keyCap(event)
    : event.key.length === 1 ? event.key.toUpperCase()
    : null;
  return name && [...heldModifiers(event), name].join("+");
}

const MODIFIER_KEYS = new Set([
  "Shift", "Control", "Alt", "AltGraph", "Meta", "OS", "CapsLock", "NumLock",
  "ScrollLock", "Fn", "FnLock", "Hyper", "Super", "Symbol", "SymbolLock",
]);

/** Whether the key only starts a shortcut. */
export const isModifierKey = ({ key }) => MODIFIER_KEYS.has(key);
