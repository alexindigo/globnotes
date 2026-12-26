// Dispatcher: Mousetrap-bound app-level keys publish bus actions per the
// active layer, including the smart selection-context resolution.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { subscribe, TOPICS } from "../bus/index.js";
import { registerModal } from "../modalState.js";
import {
  dispatchAction,
  initDispatcher,
  rebindDispatcher,
  resolveAction,
} from "../keybindings/dispatcher.js";
import { ACTIONS, LAYERS } from "../keybindings/layers.js";
import { effectiveBindings, removeCustomBinding, setCustomBinding, setLayer } from "../keybindings/store.js";
import { registerPluginCommand } from "../commands.js";
import { createCoreSettingsAdapters } from "../coreSettingsAdapters.js";

// Mousetrap reads e.which (not e.key); jsdom's KeyboardEvent ignores
// keyCode in its init dict, so define it post-construction.
const MODIFIER_PROPS = ["ctrlKey", "metaKey", "shiftKey", "altKey"];

function keyEvent(type, which, options = {}) {
  const event = new KeyboardEvent(type, {
    key: options.key ?? String.fromCharCode(which),
    modifierAltGraph: options.altGraph ?? false,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "which", { get: () => which });
  Object.defineProperty(event, "keyCode", { get: () => which });
  for (const prop of MODIFIER_PROPS) {
    if (options[prop]) {
      Object.defineProperty(event, prop, { get: () => true });
    }
  }
  return event;
}

function pressKey(which, options = {}) {
  // Bare letters bind to keypress, modifier combos to keydown (Mousetrap).
  const hasModifiers = MODIFIER_PROPS.some((p) => options[p]);
  document.dispatchEvent(
    keyEvent(hasModifiers ? "keydown" : "keypress", which, options),
  );
}

describe("dispatcher", () => {
  let unsubs;
  function collect(action) {
    const events = [];
    unsubs.push(subscribe(action, (payload) => events.push(payload ?? true)));
    return events;
  }

  beforeEach(async () => {
    localStorage.clear();
    unsubs = [];
    initDispatcher();
    // Restore the default layer through the store (localStorage is only
    // read at module load; setLayer drives the rebind subscription).
    const { setLayer } = await import("../keybindings/store.js");
    setLayer("obsidian");
  });

  afterEach(() => {
    unsubs.forEach((fn) => fn());
  });

  it("cross-layer constants publish app actions", () => {
    const newNote = collect(TOPICS.APP_NEW_NOTE);
    const goHome = collect(TOPICS.APP_GO_HOME);
    pressKey(78, { ctrlKey: true, altKey: true });
    pressKey(72, { ctrlKey: true, altKey: true });
    expect(newNote).toHaveLength(1);
    expect(goHome).toHaveLength(1);
  });

  it("the default layer binds Mod+E to toggle edit", () => {
    const toggle = collect(TOPICS.EDITOR_TOGGLE_EDIT);
    pressKey(69, { ctrlKey: true });
    expect(toggle).toHaveLength(1);
  });

  it("the default layer opens the switcher on Mod+O and leaves / unbound", () => {
    const switcher = collect(TOPICS.APP_OPEN_SWITCHER);
    pressKey("/".charCodeAt(0));
    expect(switcher).toHaveLength(0);
    pressKey(79, { ctrlKey: true });
    expect(switcher).toHaveLength(1);
  });

  it("rebinds when the layer changes", async () => {
    const switcher = collect(TOPICS.APP_OPEN_SWITCHER);
    const toggle = collect(TOPICS.EDITOR_TOGGLE_EDIT);
    // Notion layer: Ctrl+P opens the switcher; Obsidian keys are unbound.
    const { setLayer } = await import("../keybindings/store.js");
    setLayer("notion");
    pressKey(69, { ctrlKey: true });
    expect(toggle).toHaveLength(0);
    pressKey(79, { ctrlKey: true });
    expect(switcher).toHaveLength(0);
    pressKey(80, { ctrlKey: true });
    expect(switcher).toHaveLength(1);
    // Bare E is unbound too — no toggle fires.
    pressKey(69);
    expect(toggle).toHaveLength(0);
  });

  it("bare E does nothing in layers that do not bind it", async () => {
    const { setLayer } = await import("../keybindings/store.js");
    setLayer("obsidian");
    const toggle = collect(TOPICS.EDITOR_TOGGLE_EDIT);
    pressKey(69);
    expect(toggle).toHaveLength(0);
  });

  it("notion Mod+K opens the switcher with a collapsed selection", async () => {
    const { setLayer } = await import("../keybindings/store.js");
    setLayer("notion");
    const switcher = collect(TOPICS.APP_OPEN_SWITCHER);
    const insertLink = collect(TOPICS.EDITOR_INSERT_LINK);
    pressKey(75, { ctrlKey: true });
    expect(switcher).toHaveLength(1);
    expect(insertLink).toHaveLength(0);
  });

  it("notion Mod+K inserts a link with a non-collapsed selection", async () => {
    const { setLayer } = await import("../keybindings/store.js");
    setLayer("notion");
    const switcher = collect(TOPICS.APP_OPEN_SWITCHER);
    const insertLink = collect(TOPICS.EDITOR_INSERT_LINK);
    vi.spyOn(window, "getSelection").mockReturnValue({ isCollapsed: false });
    try {
      pressKey(75, { ctrlKey: true });
    } finally {
      vi.restoreAllMocks();
    }
    expect(insertLink).toHaveLength(1);
    expect(switcher).toHaveLength(0);
  });

  it("editor-internal actions are not Mousetrap-bound", async () => {
    const { setLayer } = await import("../keybindings/store.js");
    setLayer("vscode-lite");
    const bold = collect(TOPICS.EDITOR_TOGGLE_BOLD);
    pressKey(66, { ctrlKey: true });
    // Formatting goes through the editor keymap, not the dispatcher.
    expect(bold).toHaveLength(0);
  });

  it("resolveAction falls back only for selection-context bindings", () => {
    const fallback = { context: "selection", fallback: "app:open-switcher" };
    expect(resolveAction(fallback, "editor:insert-link", { isCollapsed: true }))
      .toBe("app:open-switcher");
    expect(resolveAction(fallback, "editor:insert-link", { isCollapsed: false }))
      .toBe("editor:insert-link");
    expect(resolveAction({}, "editor:insert-link", { isCollapsed: true }))
      .toBe("editor:insert-link");
  });

  it("dispatchAction publishes on the bus", () => {
    const events = collect(TOPICS.APP_OPEN_PALETTE);
    dispatchAction(TOPICS.APP_OPEN_PALETTE);
    expect(events).toHaveLength(1);
  });
  it("dialog ownership blocks global app/editor actions while the Settings action stays idempotent", () => {
    const home=collect(TOPICS.APP_GO_HOME), save=collect(TOPICS.EDITOR_SAVE), settings=collect(TOPICS.APP_OPEN_SETTINGS);
    const dialog=registerModal({name:'settings'});
    try {
      expect(dispatchAction(TOPICS.APP_GO_HOME)).toBe(false); expect(dispatchAction(TOPICS.EDITOR_SAVE)).toBe(false);
      pressKey(72,{ctrlKey:true,altKey:true}); expect(home).toEqual([]); expect(save).toEqual([]);
      expect(dispatchAction(TOPICS.APP_OPEN_SETTINGS)).toBe(true); expect(settings).toHaveLength(1);
    } finally { dialog.dispose(); }
  });
});

// A US keyboard: [key code, character, character with Shift]. Digits, letters,
// punctuation and Space, then the numeric keypad.
const PRINTABLE_KEYS = [
  ...[..."0123456789"].map((c, i) => [c.charCodeAt(0), c, ")!@#$%^&*("[i]]),
  ...[..."abcdefghijklmnopqrstuvwxyz"].map((c) => [
    c.toUpperCase().charCodeAt(0),
    c,
    c.toUpperCase(),
  ]),
  [32, " ", " "],
  [186, ";", ":"],
  [187, "=", "+"],
  [188, ",", "<"],
  [189, "-", "_"],
  [190, ".", ">"],
  [191, "/", "?"],
  [192, "`", "~"],
  [219, "[", "{"],
  [220, "\\", "|"],
  [221, "]", "}"],
  [222, "'", '"'],
  ...[..."0123456789"].map((c, i) => [96 + i, c, c]),
  ...[[106, "*"], [107, "+"], [109, "-"], [110, "."], [111, "/"]]
    .map(([code, c]) => [code, c, c]),
];
const isLetter = (character) => /[a-z]/i.test(character);
const swapCase = (character) =>
  character === character.toUpperCase()
    ? character.toLowerCase()
    : character.toUpperCase();

/** Press and release one key as a browser does: the character follows only a
 * keydown that nobody cancelled. Returns the character that arrives. */
function strike(target, code, character, modifiers = {}) {
  const shown = { key: character, ...modifiers };
  const down = keyEvent("keydown", code, shown);
  target.dispatchEvent(down);
  let typed = "";
  if (!down.defaultPrevented && !modifiers.ctrlKey && !modifiers.metaKey) {
    const press = keyEvent("keypress", character.charCodeAt(0), shown);
    target.dispatchEvent(press);
    if (!press.defaultPrevented) typed = character;
  }
  target.dispatchEvent(keyEvent("keyup", code, shown));
  return typed;
}

/** Every printable key: plain, with Shift, and both again with Caps Lock. */
function typeEverything(target) {
  const expected = [], typed = [];
  for (const capsLock of [false, true]) {
    for (const shiftKey of [false, true]) {
      for (const [code, plain, shifted] of PRINTABLE_KEYS) {
        const character = shiftKey ? shifted : plain;
        const text = capsLock && isLetter(character)
          ? swapCase(character)
          : character;
        const name = `${capsLock ? "Caps " : ""}${shiftKey ? "Shift " : ""}${code} `;
        expected.push(name + text);
        typed.push(name + strike(target, code, text, { shiftKey }));
      }
    }
  }
  return { expected, typed };
}

/** Press a shortcut written as in the layers ("Cmd+Shift+P"). */
function pressShortcut(target, shortcut) {
  const parts = shortcut.split("+"), name = parts.pop();
  const [code] = PRINTABLE_KEYS.find(([, plain]) => plain === name.toLowerCase());
  strike(target, code, name.toLowerCase(), {
    ctrlKey: parts.includes("Ctrl"),
    metaKey: parts.includes("Cmd"),
    altKey: parts.includes("Alt"),
    shiftKey: parts.includes("Shift"),
  });
}

const APP_ACTIONS = Object.keys(ACTIONS).filter((action) =>
  ACTIONS[action].binding === "app"
);
const PLUGIN_COMMAND = "plugin:sample:stamp";

describe.each([["MacIntel", "mac"], ["Linux x86_64", "other"], ["Win32", "other"]])(
  "typing and shortcuts on %s",
  (platform, side) => {
    let events, releases;
    const field = (type) => {
      const input = Object.assign(document.createElement("input"), { type });
      document.body.append(input);
      releases.push(() => input.remove());
      return input;
    };
    beforeEach(() => {
      localStorage.clear();
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      events = [];
      releases = APP_ACTIONS.map((action) =>
        subscribe(action, () => events.push(action))
      );
      releases.push(registerPluginCommand(
        "sample",
        { id: "stamp", label: "Stamp", target: "browser" },
        () => events.push(PLUGIN_COMMAND),
      ));
      initDispatcher();
      rebindDispatcher();
    });
    afterEach(() => {
      setLayer("custom");
      for (const action of [...APP_ACTIONS, PLUGIN_COMMAND]) {
        removeCustomBinding(action);
      }
      setLayer("obsidian");
      for (const release of releases) release();
      vi.restoreAllMocks();
    });

    function expectTypingUntouched(label) {
      for (const type of ["text", "password"]) {
        const { expected, typed } = typeEverything(field(type));
        expect(typed, `${label}, ${type} field`).toEqual(expected);
      }
      expect(events, label).toEqual([]);
    }

    it("no keymap takes a character from a form field", () => {
      for (const id of Object.keys(LAYERS)) {
        setLayer(id);
        expectTypingUntouched(id);
      }
    });

    it("no custom shortcut takes a character from a form field", () => {
      setLayer("custom");
      const modifiers = ["", "Shift+", "Cmd+", "Ctrl+Cmd+Alt+Shift+"];
      for (const action of [TOPICS.APP_OPEN_SETTINGS, PLUGIN_COMMAND]) {
        for (const modifier of modifiers) {
          for (const key of ["E", "/", "+"]) {
            const shortcut = modifier + key;
            setCustomBinding(action, { mac: shortcut, other: shortcut });
            expectTypingUntouched(`${action} on ${shortcut}`);
          }
        }
        removeCustomBinding(action);
      }
    });

    it("each app shortcut of each keymap works once, in and out of a field", () => {
      const targets = [document.body, field("text"), field("password")];
      let pressed = 0;
      for (const id of Object.keys(LAYERS)) {
        setLayer(id);
        for (const [action, binding] of Object.entries(effectiveBindings())) {
          if (!APP_ACTIONS.includes(action)) continue;
          for (const target of targets) {
            pressShortcut(target, binding[side]);
            expect(events.splice(0), `${id} ${binding[side]}`)
              .toEqual([binding.fallback ?? action]);
            pressed++;
          }
        }
      }
      expect(pressed).toBeGreaterThan(0);
    });

    it("a recorded Cmd or Super shortcut works once, in and out of a field", async () => {
      setLayer("custom");
      const settings = createCoreSettingsAdapters({
        getBrand: () => ({}), applyBrand() {}, writable: () => true,
        writeBrand: async () => ({}), readBrand: async () => ({}),
      });
      releases.push(() => settings.dispose());
      // The browser reports Cmd and the Windows/Super key alike, as meta.
      const shortcut = "Cmd+J";
      for (const action of [TOPICS.APP_OPEN_SETTINGS, PLUGIN_COMMAND]) {
        settings.startCapture(action);
        settings.captureKey(keyEvent("keydown", 74, { key: "j", metaKey: true }));
        expect(effectiveBindings()[action].mac).toBe(shortcut);
        for (const target of [document.body, field("text"), field("password")]) {
          pressShortcut(target, shortcut);
          await Promise.resolve();
          expect(events.splice(0), `${action} on ${platform}`).toEqual([action]);
        }
        expectTypingUntouched(`${action} recorded as ${shortcut}`);
        removeCustomBinding(action);
      }
    });

    it("a bare or shifted custom key works outside a field only", async () => {
      setLayer("custom");
      for (const [shortcut, modifiers] of [["E", {}], ["Shift+E", { shiftKey: true }]]) {
        for (const action of [TOPICS.APP_OPEN_SETTINGS, PLUGIN_COMMAND]) {
          setCustomBinding(action, { mac: shortcut, other: shortcut });
          const character = modifiers.shiftKey ? "E" : "e";
          expect(strike(field("text"), 69, character, modifiers)).toBe(character);
          expect(events, shortcut).toEqual([]);
          strike(document.body, 69, character, modifiers);
          await Promise.resolve();
          expect(events.splice(0), shortcut).toEqual([action]);
          removeCustomBinding(action);
        }
      }
    });

    // Option types characters on a Mac. Alt types none elsewhere.
    it("a custom Alt shortcut works in a field unless it types there", async () => {
      setLayer("custom");
      const typesInField = side === "mac";
      for (const [shortcut, character, modifiers] of [
        ["Alt+L", typesInField ? "@" : "l", { altKey: true }],
        ["Alt+Shift+L", typesInField ? "\uFB02" : "L", { altKey: true, shiftKey: true }],
      ]) {
        for (const action of [TOPICS.APP_OPEN_SETTINGS, PLUGIN_COMMAND]) {
          setCustomBinding(action, { mac: shortcut, other: shortcut });
          for (const type of ["text", "password"]) {
            const typed = strike(field(type), 76, character, modifiers);
            await Promise.resolve();
            expect([typed, events.splice(0)], `${action} on ${shortcut}, ${type} field`)
              .toEqual(typesInField ? [character, []] : ["", [action]]);
          }
          strike(document.body, 76, character, modifiers);
          await Promise.resolve();
          expect(events.splice(0), `${action} on ${shortcut}`).toEqual([action]);
          removeCustomBinding(action);
        }
      }
    });

    it("a custom Alt shortcut with a named key works in and out of a field", async () => {
      setLayer("custom");
      for (const [shortcut, code, key] of [["Alt+Enter", 13, "Enter"], ["Alt+F2", 113, "F2"]]) {
        for (const action of [TOPICS.APP_OPEN_SETTINGS, PLUGIN_COMMAND]) {
          setCustomBinding(action, { mac: shortcut, other: shortcut });
          for (const target of [document.body, field("text"), field("password")]) {
            strike(target, code, key, { altKey: true });
            await Promise.resolve();
            expect(events.splice(0), `${action} on ${shortcut}`).toEqual([action]);
          }
          removeCustomBinding(action);
        }
      }
    });

    // Chromium and Firefox report a character typed with AltGr, or with Ctrl+Alt
    // in its place on Windows, as AltGraph without Ctrl and Alt.
    it.runIf(side === "other")("AltGr types into a field beside Ctrl+Alt shortcuts", () => {
      setLayer("custom");
      for (const action of [TOPICS.APP_OPEN_SETTINGS, PLUGIN_COMMAND]) {
        for (const shortcut of ["Ctrl+Alt+Q", "Ctrl+Alt+Shift+L"]) {
          setCustomBinding(action, { mac: shortcut, other: shortcut });
          for (const type of ["text", "password"]) {
            for (const [code, character, shiftKey] of [
              [78, "\u0144"], [72, "\u0127"], [81, "@"], [76, "\u0141", true],
            ]) {
              expect(strike(field(type), code, character, { altGraph: true, shiftKey }))
                .toBe(character);
            }
          }
          expect(events, `${action} on ${shortcut}`).toEqual([]);
        }
        removeCustomBinding(action);
      }
    });

    it("Ctrl+Alt+N and Ctrl+Alt+H work once, in and out of a field", () => {
      for (const target of [document.body, field("text"), field("password")]) {
        for (const [code, key, action] of [
          [78, side === "mac" ? "Dead" : "n", TOPICS.APP_NEW_NOTE],
          [72, side === "mac" ? "\u02D9" : "h", TOPICS.APP_GO_HOME],
        ]) {
          // Firefox on a Mac reports AltGraph for every Option key.
          for (const altGraph of side === "mac" ? [false, true] : [false]) {
            strike(target, code, key, { ctrlKey: true, altKey: true, altGraph });
            expect(events.splice(0), `${key} on ${platform}`).toEqual([action]);
          }
        }
      }
    });

    it("a shortcut with an unknown modifier is skipped with one error", () => {
      setLayer("custom");
      const report = vi.spyOn(console, "error").mockImplementation(() => {});
      for (const action of [TOPICS.APP_OPEN_SETTINGS, PLUGIN_COMMAND]) {
        report.mockClear();
        setCustomBinding(action, { mac: "Hyper+E", other: "Hyper+E" });
        expect(report.mock.calls).toEqual([[
          `Shortcut "Hyper+E" for ${action} has an unknown modifier and is not used.`,
        ]]);
        expectTypingUntouched("Hyper+E");
        strike(document.body, 69, "e");
        expect(events).toEqual([]);
        // The others still work.
        pressShortcut(document.body, LAYERS.obsidian.bindings[TOPICS.APP_OPEN_SWITCHER][side]);
        expect(events.splice(0)).toEqual([TOPICS.APP_OPEN_SWITCHER]);
        removeCustomBinding(action);
      }
    });
  },
);
