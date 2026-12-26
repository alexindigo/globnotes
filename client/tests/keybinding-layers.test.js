// Layer matrix correctness: every layer's bindings must reference known
// actions, carry per-platform keys, and include the cross-layer constants.
import { afterEach, describe, expect, it, vi } from "vitest";

import { TOPICS } from "../bus/topics.js";
import {
  ACTIONS,
  CUSTOM_BASE_LAYER_ID,
  CUSTOM_LAYER_ID,
  DEFAULT_LAYER_ID,
  LAYERS,
  LAYER_ORDER,
} from "../keybindings/layers.js";
import {
  isModifierKey,
  pressedShortcuts,
  recordedShortcut,
  shortcutName,
  worksInTextInput,
} from "../keybindings/keys.js";

describe("keybinding layer matrix", () => {
  it("resolves every id in LAYER_ORDER (Custom resolved by the store)", () => {
    for (const id of LAYER_ORDER) {
      if (id === CUSTOM_LAYER_ID) continue;
      expect(LAYERS[id], `layer ${id}`).toBeTruthy();
    }
  });

  it("only binds actions that exist in ACTIONS", () => {
    for (const layer of Object.values(LAYERS)) {
      for (const [action, binding] of Object.entries(layer.bindings)) {
        expect(ACTIONS[action], `${layer.id} binds ${action}`).toBeTruthy();
        expect(typeof binding.mac, `${action} mac`).toBe("string");
        expect(typeof binding.other, `${action} other`).toBe("string");
        if (binding.alias) {
          expect(typeof binding.alias.mac).toBe("string");
          expect(typeof binding.alias.other).toBe("string");
        }
        if (binding.context) {
          expect(binding.context).toBe("selection");
          expect(typeof binding.fallback).toBe("string");
        }
      }
    }
  });

  it("every action's binding mechanism is app or editor", () => {
    for (const [action, meta] of Object.entries(ACTIONS)) {
      expect(
        ["app", "editor"],
        `${action} binding mechanism`,
      ).toContain(meta.binding);
      expect(typeof meta.label).toBe("string");
    }
  });

  it("every layer keeps the cross-layer constants", () => {
    for (const layer of Object.values(LAYERS)) {
      expect(layer.bindings[TOPICS.APP_NEW_NOTE]).toEqual({
        mac: "Ctrl+Alt+N",
        other: "Ctrl+Alt+N",
      });
      expect(layer.bindings[TOPICS.APP_GO_HOME]).toEqual({
        mac: "Ctrl+Alt+H",
        other: "Ctrl+Alt+H",
      });
      expect(layer.bindings[TOPICS.EDITOR_EXIT_EDIT]).toEqual({
        mac: "Escape",
        other: "Escape",
      });
    }
  });

  it("all layers save with Mod+S and keep Ctrl/Cmd+Enter as alias", () => {
    for (const id of Object.keys(LAYERS)) {
      const save = LAYERS[id].bindings[TOPICS.EDITOR_SAVE];
      expect(save, `${id} Mod+S`).toEqual({
        mac: "Cmd+S",
        other: "Ctrl+S",
        alias: { mac: "Cmd+Enter", other: "Ctrl+Enter" },
      });
    }
  });

  it("all layers toggle bold and italic with Mod+B and Mod+I", () => {
    for (const { id, bindings } of Object.values(LAYERS)) {
      expect(bindings[TOPICS.EDITOR_TOGGLE_BOLD], `${id} bold`).toEqual({
        mac: "Cmd+B",
        other: "Ctrl+B",
      });
      expect(bindings[TOPICS.EDITOR_TOGGLE_ITALIC], `${id} italic`).toEqual({
        mac: "Cmd+I",
        other: "Ctrl+I",
      });
    }
  });

  it("descriptions resolve the Mod token per platform", () => {
    // Module-load resolution: jsdom reports a non-mac platform, so the
    // prose reads Ctrl (mac builds interpolate Cmd).
    for (const layer of Object.values(LAYERS)) {
      expect(layer.description, `${layer.id} description`).not.toContain(
        "Mod+",
      );
    }
    expect(LAYERS.obsidian.description).toContain("Ctrl+E toggles edit/view");
  });

  it("the default and Custom base are Obsidian, with Mod+E to toggle edit", () => {
    expect(DEFAULT_LAYER_ID).toBe("obsidian");
    expect(CUSTOM_BASE_LAYER_ID).toBe(DEFAULT_LAYER_ID);
    expect(LAYERS[DEFAULT_LAYER_ID].bindings[TOPICS.EDITOR_TOGGLE_EDIT]).toEqual({
      mac: "Cmd+E",
      other: "Ctrl+E",
    });
  });

  it("the default layer opens the quick switcher with Mod+O, not a bare key", () => {
    expect(LAYERS[DEFAULT_LAYER_ID].bindings[TOPICS.APP_OPEN_SWITCHER]).toEqual({
      mac: "Cmd+O",
      other: "Ctrl+O",
    });
    expect(LAYER_ORDER).not.toContain("legacy");
    expect(LAYERS.legacy).toBeUndefined();
  });
});

describe("shortcut notation", () => {
  afterEach(() => vi.restoreAllMocks());
  const on = (platform) => vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
  const altKey = true, ctrlKey = true, metaKey = true, shiftKey = true;
  const down = (key, keyCode, modifiers) => new KeyboardEvent("keydown", { key, keyCode, ...modifiers });

  it("has one spelling for a shortcut, and none with an unknown modifier", () => {
    const spellings = [
      ["Ctrl+Shift+K", "Ctrl+Shift+K"],
      ["shift+Ctrl+k", "Ctrl+Shift+K"],
      ["Alt+Cmd+Ctrl+E", "Ctrl+Cmd+Alt+E"],
      ["Ctrl+Ctrl+J", "Ctrl+J"],
      ["Escape", "ESCAPE"],
      ["Alt+ArrowLeft", "Alt+ARROWLEFT"],
      ["+", "+"],
      ["Shift++", "Shift++"],
      ["Ctrl++", "Ctrl++"],
      ["Ctrl+-", "Ctrl+-"],
      ["Ctrl+ ", "Ctrl+ "],
      ["Hyper+E", null],
      ["Hyper+Ctrl+E", null],
      ["E+K", null],
    ];
    expect(spellings.map(([key]) => [key, shortcutName(key)])).toEqual(spellings);
  });

  it("reads a press by its character, then with Ctrl, Cmd or Alt by its key", () => {
    const presses = [
      [["s", 83, { ctrlKey }], ["Ctrl+S"]],
      [["K", 75, { ctrlKey, shiftKey }], ["Ctrl+Shift+K"]],
      [["!", 49, { ctrlKey, shiftKey }], ["Ctrl+Shift+!", "Ctrl+Shift+1"]],
      [["~", 192, { ctrlKey, shiftKey }], ["Ctrl+Shift+~", "Ctrl+Shift+`"]],
      [["Dead", 78, { ctrlKey, altKey }], ["Ctrl+Alt+DEAD", "Ctrl+Alt+N"]],
      [["@", 76, { altKey }], ["Alt+@", "Alt+L"]],
      [["\u044B", 83, { ctrlKey }], ["Ctrl+\u042B", "Ctrl+S"]],
      [["1", 97, { ctrlKey }], ["Ctrl+1"]],
      [["ArrowLeft", 37, { metaKey }], ["Cmd+ARROWLEFT"]],
      // Without them only the character counts, so AltGr+L is not Shift+L.
      [["!", 49, { shiftKey }], ["Shift+!"]],
      [["\u0141", 76, { shiftKey }], ["Shift+\u0141"]],
      [["e", 69, {}], ["E"]],
    ];
    expect(presses.map(([press]) => [press, pressedShortcuts(down(...press))])).toEqual(presses);
    // The browser's autofill sends a keydown that has no key.
    expect(pressedShortcuts(new Event("keydown"))).toEqual([]);
  });

  it.each([["MacIntel", false], ["iPad", false], ["Win32", true], ["Linux x86_64", true]])(
    "only a press that types nothing works in text input on %s",
    (platform, altWithCharacter) => {
      on(platform);
      const presses = [
        [["k", 75, { ctrlKey }], true],
        [["k", 75, { metaKey }], true],
        [["n", 78, { ctrlKey, altKey }], true],
        [["\u00A1", 49, { metaKey, altKey }], true],
        // Option types a character on a Mac.
        [["@", 76, { altKey }], altWithCharacter],
        [["K", 75, { altKey, shiftKey }], altWithCharacter],
        [[" ", 32, { altKey }], altWithCharacter],
        [["Dead", 69, { altKey }], altWithCharacter],
        [["Enter", 13, { altKey }], true],
        [["ArrowLeft", 37, { altKey, shiftKey }], true],
        [["F2", 113, { altKey }], true],
        [["e", 69, {}], false],
        [["E", 69, { shiftKey }], false],
        [["Escape", 27, {}], false],
        [["Tab", 9, { shiftKey }], false],
        [["\u0144", 78, { modifierAltGraph: true }], false],
      ];
      expect(presses.map(([press]) => [press, worksInTextInput(down(...press))])).toEqual(presses);
    },
  );

  it.each(["MacIntel", "Linux x86_64"])("records a press on %s, or refuses it", (platform) => {
    on(platform);
    const mac = platform === "MacIntel";
    const presses = [
      [["j", 74, { ctrlKey, shiftKey }], "Ctrl+Shift+J"],
      [["!", 49, { ctrlKey, shiftKey }], "Ctrl+Shift+!"],
      [["ArrowLeft", 37, { altKey }], "Alt+ArrowLeft"],
      [["+", 107, { metaKey }], "Cmd++"],
      [["@", 76, { altKey }], "Alt+@"],
      // Ctrl or Cmd keep Option from typing, so the key is what counts.
      [["\u02D9", 72, { ctrlKey, altKey }], mac ? "Ctrl+Alt+H" : "Ctrl+Alt+\u02D9"],
      [["Dead", 78, { ctrlKey, altKey }], mac ? "Ctrl+Alt+N" : null],
      [["Dead", 69, { altKey }], null],
      [["Dead", 220, {}], null],
      [["F5", 116, { ctrlKey }], null],
      [["Shift", 16, { shiftKey }], null],
    ];
    expect(presses.map(([press]) => [press, recordedShortcut(down(...press))])).toEqual(presses);
    expect(["Shift", "Control", "AltGraph", "Meta", "F5", "Dead"].map((key) => isModifierKey({ key })))
      .toEqual([true, true, true, true, false, false]);
  });
});
