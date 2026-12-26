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
import { isGlobalKey, toCm6, toMousetrap, toProseMirror } from "../keybindings/keys.js";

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
    expect(isGlobalKey(LAYERS[DEFAULT_LAYER_ID].bindings[TOPICS.APP_OPEN_SWITCHER].other)).toBe(true);
    expect(LAYER_ORDER).not.toContain("legacy");
    expect(LAYERS.legacy).toBeUndefined();
  });
});

describe("key notation converters", () => {
  afterEach(() => vi.restoreAllMocks());

  it("uses Mousetrap's names, where Cmd is meta", () => {
    expect(toMousetrap("Cmd+Shift+K")).toBe("meta+shift+k");
    expect(toMousetrap("Ctrl+Cmd+Alt+E")).toBe("ctrl+meta+alt+e");
    expect(toMousetrap("Ctrl+Alt+N")).toBe("ctrl+alt+n");
    expect(toMousetrap("Escape")).toBe("escape");
    expect(["+", "Shift++", "Ctrl++"].map(toMousetrap)).toEqual([
      "+",
      "shift++",
      "ctrl++",
    ]);
  });

  it("has no Mousetrap sequence for a modifier it does not know", () => {
    expect(["Hyper+E", "Hyper+Ctrl+E", "E+K"].map(toMousetrap)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("names a key for CodeMirror and ProseMirror", () => {
    // [key, both, or CodeMirror then ProseMirror]
    const names = [
      // Cmd is Meta, never Mod, which is Ctrl outside macOS.
      ["Cmd+S", ["Meta-s"]],
      ["Ctrl+S", ["Ctrl-s"]],
      ["Alt+C", ["Alt-c"]],
      ["Cmd+Alt+1", ["Meta-Alt-1"]],
      ["Cmd+Enter", ["Meta-Enter"]],
      ["Shift+Tab", ["Shift-Tab"]],
      ["Escape", ["Escape"]],
      // The libraries look up "K" or "k", depending on the other modifiers.
      ["Ctrl+Shift+K", ["Ctrl-Shift-K", "Ctrl-Shift-k"]],
      ["Shift+E", ["Shift-E", "Shift-e"]],
      ["Ctrl+Shift+1", ["Ctrl-Shift-1"]],
      ["Ctrl+Shift+`", ["Ctrl-Shift-`"]],
      ["Ctrl+-", ["Ctrl--"]],
      ["Ctrl++", ["Ctrl-+"]],
      ["Cmd++", ["Meta-+"]],
      ["Ctrl+Shift++", ["Ctrl-+"], ["Ctrl-Shift-+"]],
      ["Ctrl+Shift+!", ["Ctrl-!"], ["Ctrl-Shift-!"]],
      ["Ctrl+Shift+Л", ["Ctrl-Л"], ["Ctrl-Shift-Л", "Ctrl-Shift-л"]],
      // Not bound.
      ["Hyper+E", []],
      ["Hyper+Ctrl+E", []],
      ["E+K", []],
    ];
    expect(names.map(([key]) => [key, toCm6(key), toProseMirror(key)]))
      .toEqual(names.map(([key, cm6, proseMirror = cm6]) => [key, cm6, proseMirror]));
  });

  it.each([["MacIntel", false], ["iPad", false], ["Win32", true], ["Linux x86_64", true]])(
    "only a shortcut that types nothing in a text field is global on %s",
    (platform, altWithCharacter) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      const keys = [
        ["Ctrl+K", true],
        ["Cmd+K", true],
        ["Cmd+Shift+K", true],
        ["Ctrl++", true],
        ["Ctrl+Alt+N", true],
        ["Cmd+Alt+1", true],
        // Option types a character on a Mac.
        ["Alt+K", altWithCharacter],
        ["Alt+Shift+K", altWithCharacter],
        ["Shift+Alt+K", altWithCharacter],
        ["Alt+@", altWithCharacter],
        ["Alt++", altWithCharacter],
        ["Alt+ ", altWithCharacter],
        ["Alt+Enter", true],
        ["Alt+Shift+ArrowLeft", true],
        ["Alt+F2", true],
        ["E", false],
        ["Escape", false],
        ["Shift+E", false],
        ["Shift+Tab", false],
        ["+", false],
        ["Shift++", false],
        ["Hyper+E", false],
        ["Hyper+Ctrl+E", false],
      ];
      expect(keys.map(([key]) => [key, isGlobalKey(key)])).toEqual(keys);
    },
  );
});
