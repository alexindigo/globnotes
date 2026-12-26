// Latent-conflict fixes: CM6 Mod-Enter precedence, Mod-I vs italic, and
// the Esc ordering (collapse first, exit second). Drives real keydown
// events through a real EditorView with the layer keymap installed.
import { afterEach, describe, expect, it } from "vitest";
import { Editor, defaultValueCtx, editorViewCtx, rootCtx } from "@milkdown/core";
import { commonmark } from "@milkdown/preset-commonmark";
import { Plugin } from "prosemirror-state";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

import { subscribe, TOPICS } from "../bus/index.js";
import {
  cm6LayerKeymap,
  milkdownLayerKeymap,
  SESSION_ACTIONS,
} from "../keybindings/editor-keymap.js";
import { boundKeys } from "../keybindings/bound.js";
import { ACTIONS } from "../keybindings/layers.js";
import { sourceActionMap } from "../sourceEditorActions.js";
import { wysiwygCommandMap } from "../wysiwygEditorActions.js";
import {
  effectiveBindings,
  removeCustomBinding,
  setCustomBinding,
  setLayer,
} from "../keybindings/store.js";
import { registerPluginCommand } from "../commands.js";
import { createCoreSettingsAdapters } from "../coreSettingsAdapters.js";

const views = [];
afterEach(() => { for (const view of views.splice(0)) view.destroy(); });
function makeView(doc = "one two\nthree") {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      // Multi-cursor must be opted into; enabled so the Escape-ordering
      // test can exercise a multi-cursor selection.
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        history(),
        cm6LayerKeymap(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
      ],
    }),
  });
  views.push(view);
  return view;
}

function keydown(view, key, options = {}) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  for (const prop of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) {
    if (options[prop]) Object.defineProperty(event, prop, { get: () => true });
  }
  view.contentDOM.dispatchEvent(event);
}

describe("editor keymap latent conflicts", () => {
  it("Mod-Enter runs save instead of insertBlankLine", () => {
    setLayer("obsidian");
    const events = [];
    const unsub = subscribe(TOPICS.EDITOR_SAVE, () => events.push(true));
    const view = makeView("one two\nthree");
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    keydown(view, "Enter", { ctrlKey: true });
    unsub();
    // The save action fired and the default insertBlankLine never ran.
    expect(events).toHaveLength(1);
    expect(view.state.doc.toString()).toBe("one two\nthree");
  });

  it("the layer's Mod-I binding wins over selectParentSyntax", () => {
    setLayer("vscode-lite");
    const events = [];
    const unsub = subscribe(TOPICS.EDITOR_TOGGLE_ITALIC, () =>
      events.push(true));
    const view = makeView("plain `code` here");
    view.dispatch({ selection: EditorSelection.cursor(9) });
    keydown(view, "i", { ctrlKey: true });
    unsub();
    expect(events).toHaveLength(1);
    // selectParentSyntax would have selected the inline code node.
    expect(view.state.selection.main.from).toBe(9);
  });

  it("Escape collapses a multi-cursor selection before exiting", () => {
    setLayer("obsidian");
    const exits = [];
    const unsub = subscribe(TOPICS.EDITOR_EXIT_EDIT, () => exits.push(true));
    const view = makeView("one two\nthree");
    view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.cursor(0),
        EditorSelection.cursor(3),
      ]),
    });
    keydown(view, "Escape");
    // First press: cursors collapsed, no exit published.
    expect(view.state.selection.ranges).toHaveLength(1);
    expect(exits).toHaveLength(0);
    // Second press: selection already simple, exit-edit fires.
    keydown(view, "Escape");
    expect(exits).toHaveLength(1);
    unsub();
  });

  it("Escape exits when the selection is already simple", () => {
    setLayer("obsidian");
    const exits = [];
    const unsub = subscribe(TOPICS.EDITOR_EXIT_EDIT, () => exits.push(true));
    const view = makeView("one two\nthree");
    keydown(view, "Escape");
    expect(exits).toHaveLength(1);
    unsub();
  });

  it("resolves editor-bound keys per layer (save alias, formatting)", () => {
    setLayer("obsidian");
    const keys = boundKeys();
    const byKey = (key) => keys.filter((k) => k.key === key);
    // Mod+S primary with Mod+Enter alias, headings, link. (jsdom reports
    // a non-mac platform, so the "other" platform keys resolve.)
    expect(byKey("Ctrl+S").map((k) => k.action)).toEqual(["editor:save"]);
    expect(byKey("Ctrl+Enter").map((k) => k.action)).toContain("editor:save");
    expect(byKey("Ctrl+Alt+1").map((k) => k.action)).toEqual([
      "editor:heading-1",
    ]);
    // App-rebound combos are shadowed in the editor keymap.
    expect(byKey("Ctrl+E").map((k) => k.owner)).toEqual(["app"]);

    setLayer("vscode-lite");
    const vsKeys = boundKeys().filter((k) => k.owner === "editor");
    expect(vsKeys.map((k) => `${k.key}=${k.action}`)).toContain(
      "Ctrl+B=editor:toggle-bold",
    );
    expect(vsKeys.map((k) => `${k.key}=${k.action}`)).toContain(
      "Ctrl+I=editor:toggle-italic",
    );
  });

  it("the rich editor leaves the find key to the browser and keeps its own keys", () => {
    setLayer("obsidian");
    const { handleKeyDown } = milkdownLayerKeymap().props;
    const view = { state: {}, dispatch() {} };
    const claims = (key, options = {}) =>
      handleKeyDown(
        view,
        new KeyboardEvent("keydown", { key, ctrlKey: true, ...options }),
      );
    expect(claims("f")).toBe(false);
    expect({
      save: claims("s"),
      bold: claims("b"),
      heading: claims("1", { altKey: true }),
      appLevel: claims("o"),
    }).toEqual({ save: true, bold: true, heading: true, appLevel: true });
  });

  it("editors keep the characters of a bare or shifted app shortcut", () => {
    setLayer("custom");
    const action = TOPICS.APP_OPEN_SETTINGS;
    const claims = (shortcut, key, options) => {
      setCustomBinding(action, { mac: shortcut, other: shortcut });
      const event = () => new KeyboardEvent("keydown", { key, cancelable: true, ...options });
      const typed = event();
      makeView().contentDOM.dispatchEvent(typed);
      const { handleKeyDown } = milkdownLayerKeymap().props;
      return [typed.defaultPrevented, handleKeyDown({ state: {}, dispatch() {} }, event())];
    };
    try {
      expect(claims("E", "e")).toEqual([false, false]);
      expect(claims("Shift+E", "E", { shiftKey: true })).toEqual([false, false]);
      expect(claims("+", "-")).toEqual([false, false]);
      expect(claims("Ctrl+J", "j", { ctrlKey: true })).toEqual([true, true]);
    } finally {
      removeCustomBinding(action);
      setLayer("obsidian");
    }
  });

  it("a recorded shortcut answers to its own keys in both editors", () => {
    setLayer("custom");
    const action = TOPICS.EDITOR_TOGGLE_BOLD, events = [];
    const unsubscribe = subscribe(action, () => events.push(action));
    const settings = createCoreSettingsAdapters({
      getBrand: () => ({}), applyBrand() {}, writable: () => true,
      writeBrand: async () => ({}), readBrand: async () => ({}),
    });
    const press = (key, keyCode, modifiers = {}) =>
      new KeyboardEvent("keydown", { key, keyCode, cancelable: true, ...modifiers });
    const ctrlKey = true, metaKey = true, shiftKey = true;
    // [stored as, the keys pressed to record it, others that must do nothing]
    const shortcuts = [
      ["Cmd+J", ["j", 74, { metaKey }], [["j", 74, { ctrlKey }], ["j", 74]]],
      ["Ctrl+J", ["j", 74, { ctrlKey }], [["j", 74, { metaKey }], ["j", 74]]],
      ["Ctrl+Cmd+J", ["j", 74, { ctrlKey, metaKey }], [["j", 74, { ctrlKey }], ["j", 74, { metaKey }]]],
      // "+" on the numeric keypad, then with Shift on a US keyboard.
      ["Ctrl++", ["+", 107, { ctrlKey }], [["-", 109, { ctrlKey }], ["-", 189, { ctrlKey }]]],
      ["Ctrl+Shift++", ["+", 187, { ctrlKey, shiftKey }], [["-", 189, { ctrlKey }], ["_", 189, { ctrlKey, shiftKey }], ["=", 187, { ctrlKey }]]],
      ["Cmd+Shift++", ["+", 187, { metaKey, shiftKey }], [["+", 187, { ctrlKey, shiftKey }], ["-", 189, { metaKey }]]],
      ["Ctrl+-", ["-", 189, { ctrlKey }], [["+", 187, { ctrlKey, shiftKey }]]],
    ];
    try {
      const seen = shortcuts.map(([stored, own, others]) => {
        settings.startCapture(action);
        settings.captureKey(press(...own));
        const { handleKeyDown } = milkdownLayerKeymap().props;
        const inBoth = (keys) => {
          makeView().contentDOM.dispatchEvent(press(...keys));
          const source = events.splice(0).length;
          handleKeyDown({ state: {}, dispatch() {} }, press(...keys));
          return [source, events.splice(0).length];
        };
        const { mac, other } = effectiveBindings()[action];
        return [mac, other, inBoth(own), others.map(inBoth)];
      });
      expect(seen).toEqual(shortcuts.map(([stored, , others]) =>
        [stored, stored, [1, 1], others.map(() => [0, 0])]));
    } finally {
      settings.dispose();
      unsubscribe();
      removeCustomBinding(action);
      setLayer("obsidian");
    }
  });

  it("VS Code-lite leaves Ctrl+Shift+K to the source editor, which deletes the line", () => {
    setLayer("vscode-lite");
    const events = [];
    const releases = Object.keys(ACTIONS).map((topic) => subscribe(topic, () => events.push(topic)));
    try {
      const view = makeView("one\ntwo\nthree");
      view.dispatch({ selection: EditorSelection.cursor(5) });
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", {
        key: "K", keyCode: 75, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }));
      expect([view.state.doc.toString(), events]).toEqual(["one\nthree", []]);
    } finally {
      for (const release of releases) release();
      setLayer("obsidian");
    }
  });

  it("both editors leave out a shortcut with an unknown modifier and keep the others", () => {
    setLayer("custom");
    const action = TOPICS.EDITOR_TOGGLE_BOLD, events = [];
    const releases = [action, TOPICS.EDITOR_TOGGLE_ITALIC].map((topic) =>
      subscribe(topic, () => events.push(topic)));
    setCustomBinding(action, { mac: "Hyper+E", other: "Hyper+E" });
    try {
      const { handleKeyDown } = milkdownLayerKeymap().props;
      for (const [key, options] of [["e", {}], ["i", { ctrlKey: true }]]) {
        keydown(makeView(), key, options);
        handleKeyDown({ state: {}, dispatch() {} }, new KeyboardEvent("keydown", { key, ...options }));
      }
      expect(events).toEqual([TOPICS.EDITOR_TOGGLE_ITALIC, TOPICS.EDITOR_TOGGLE_ITALIC]);
    } finally {
      for (const release of releases) release();
      removeCustomBinding(action);
      setLayer("obsidian");
    }
  });

  it("mounted editors give a key up when a plugin command takes it", () => {
    setLayer("custom");
    const id = "plugin:sample:stamp";
    setCustomBinding(id, { mac: "Cmd+B", other: "Ctrl+B" });
    const events = [];
    const unsubscribe = subscribe(TOPICS.EDITOR_TOGGLE_BOLD, () =>
      events.push("bold"));
    const source = makeView("one two");
    const { handleKeyDown } = milkdownLayerKeymap().props;
    const pressBoth = () => {
      keydown(source, "b", { ctrlKey: true });
      return handleKeyDown(
        { state: {}, dispatch() {} },
        new KeyboardEvent("keydown", { key: "b", ctrlKey: true }),
      );
    };
    let release;
    try {
      expect([pressBoth(), events.splice(0)]).toEqual([true, ["bold", "bold"]]);
      // Plugins can arrive after the editor is open.
      release = registerPluginCommand(
        "sample",
        { id: "stamp", label: "Stamp", target: "browser" },
        () => {},
      );
      expect([pressBoth(), events.splice(0)]).toEqual([false, []]);
    } finally {
      release?.();
      unsubscribe();
      removeCustomBinding(id);
      setLayer("obsidian");
    }
  });

  it("each editor action is done by the page or by the editors, and only find is missing in the rich one", () => {
    const editorActions = Object.keys(ACTIONS).filter((action) =>
      ACTIONS[action].binding === "editor" && !SESSION_ACTIONS.has(action)
    );
    expect(editorActions.filter((action) => !(action in sourceActionMap)))
      .toEqual([]);
    expect(editorActions.filter((action) => !(action in wysiwygCommandMap)))
      .toEqual([TOPICS.EDITOR_FIND]);
  });

  it("Milkdown's installed layer action wins over a conflicting default without editing the document", async () => {
    setLayer("vscode-lite");
    const mount = document.createElement("div"); document.body.append(mount);
    const events = [];
    const release = subscribe(TOPICS.EDITOR_TOGGLE_BOLD, () => events.push("bold"));
    const editor = await Editor.make().config(ctx => {
      // Use the same real editor/schema integration as the Properties tests.
      ctx.set(rootCtx, mount); ctx.set(defaultValueCtx, "Original document");
    }).use(commonmark).create();
    try {
      const view = editor.action(ctx => ctx.get(editorViewCtx));
      const before = view.state.doc;
      const selection = view.state.selection;
      let conflictingDefault = 0;
      const conflict = new Plugin({ props: { handleKeyDown(current, event) {
        if (event.key !== "b" || !event.ctrlKey) return false;
        conflictingDefault++; current.dispatch(current.state.tr.insertText("wrong")); return true;
      } } });
      view.updateState(view.state.reconfigure({ plugins: [milkdownLayerKeymap(), conflict, ...view.state.plugins] }));
      view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true, cancelable: true }));
      expect(events).toEqual(["bold"]);
      expect(conflictingDefault).toBe(0);
      expect(view.state.doc.eq(before)).toBe(true);
      expect(view.state.selection.eq(selection)).toBe(true);
    } finally { release(); await editor.destroy(); mount.remove(); }
  });
});
