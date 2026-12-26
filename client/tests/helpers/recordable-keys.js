// Every kind of key that Settings can record, as browsers report it, with every
// combination of modifiers. Used for the page and for both real editors.
import { createCoreSettingsAdapters } from "../../coreSettingsAdapters.js";
import { isMac } from "../../keybindings/keys.js";
import { effectiveBindings, removeCustomBinding, setLayer } from "../../keybindings/store.js";

const NAMED = [
  [13, "Enter"], [9, "Tab"], [8, "Backspace"], [46, "Delete"],
  [38, "ArrowUp"], [40, "ArrowDown"], [37, "ArrowLeft"], [39, "ArrowRight"],
  [36, "Home"], [35, "End"], [33, "PageUp"], [34, "PageDown"],
].map(([keyCode, key]) => [keyCode, key, key, key, key]);

// [key code, character, with Shift, on a Mac with Option, with Option and Shift]
const CHARACTERS = [
  // A US keyboard, with the numeric keypad's "+" and "1".
  [69, "e", "E", "Dead", "\u00B4"], [83, "s", "S", "\u00DF", "\u00CD"],
  [49, "1", "!", "\u00A1", "\u2044"], [53, "5", "%", "\u221E", "\uFB01"],
  [32, " ", " ", "\u00A0", "\u00A0"], [187, "=", "+", "\u2260", "\u00B1"],
  [189, "-", "_", "\u2013", "\u2014"], [191, "/", "?", "\u00F7", "\u00BF"],
  [192, "`", "~", "Dead", "`"], [219, "[", "{", "\u201C", "\u201D"],
  [107, "+", "+", "+", "+"], [97, "1", "1", "1", "1"],
  // German: "@" on Option+L, "/" on Shift+7, "+" without Shift, and "\u00DF",
  // which has no single capital letter.
  [76, "l", "L", "@", "\uFB02"], [55, "7", "/", "|", "\\"],
  [187, "+", "*", "\u00B1", "\uF8FF"], [219, "\u00DF", "?", "\u00BF", "\u02D9"],
  [191, "#", "'", "\u2018", "\u2019"],
  // French digits, a Russian and a Turkish letter.
  [49, "&", "1", "\uF8FF", "\u00B4"], [50, "\u00E9", "2", "\u00EB", "\u2122"],
  [83, "\u044B", "\u042B", "\u044B", "\u042B"], [73, "\u0131", "I", "\u0131", "I"],
];
// Characters typed with AltGr come without Ctrl and Alt.
const ALTGR = [[81, "@"], [78, "\u0144"], [69, "\u20AC"], [76, "\u0141", true]];

/** A keydown with exactly the fields that a browser reports. */
export function reported(key, keyCode, fields = {}) {
  const event = new KeyboardEvent("keydown", { key, keyCode, bubbles: true, cancelable: true, ...fields });
  Object.defineProperty(event, "which", { value: keyCode });
  return event;
}

/** All presses on the current platform: [key, key code, modifiers]. `types`
 * tells whether the press types a character in a text field. */
export function recordablePresses() {
  const presses = [];
  for (const [keys, named] of [[NAMED, true], [CHARACTERS, false]]) {
    for (const [keyCode, ...characters] of keys) {
      for (let held = 0; held < 16; held++) {
        const [ctrlKey, metaKey, altKey, shiftKey] = [1, 2, 4, 8].map((bit) => !!(held & bit));
        const option = isMac() && altKey;
        const key = characters[(option ? 2 : 0) + (shiftKey ? 1 : 0)];
        // A dead key needs Ctrl or Cmd to be a shortcut.
        if (key === "Dead" && !ctrlKey && !metaKey) continue;
        const commanded = ctrlKey || metaKey;
        presses.push({
          press: [key, keyCode, { ctrlKey, metaKey, altKey, shiftKey }],
          types: !named && !commanded && (!altKey || isMac()),
          // A named key without Ctrl, Cmd or Alt belongs to the text field.
          inField: commanded || (altKey && (named || !isMac())),
        });
      }
    }
  }
  if (!isMac()) {
    for (const [keyCode, key, shiftKey = false] of ALTGR) {
      presses.push({ press: [key, keyCode, { shiftKey, modifierAltGraph: true }], types: true, inField: false });
    }
  }
  return presses;
}

/** Record a press for an action as Settings does. Returns what it shows, and
 * its message. */
export function record(action, press) {
  setLayer("custom");
  removeCustomBinding(action);
  const settings = createCoreSettingsAdapters({
    getBrand: () => ({}), applyBrand() {}, writable: () => true,
    writeBrand: async () => ({}), readBrand: async () => ({}),
  });
  settings.startCapture(action);
  settings.captureKey(reported(...press));
  const { capturing, message } = settings.keybindings();
  settings.dispose();
  return { stored: effectiveBindings()[action]?.[isMac() ? "mac" : "other"], capturing, message };
}
