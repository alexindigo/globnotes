// Every editor shortcut of every keymap, pressed in both real editors as a US
// keyboard reports it. CodeMirror and ProseMirror read the platform once, when
// they load, so each platform needs its own test file, which sets
// navigator.platform before it imports this one.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { MilkdownProvider } from "@milkdown/vue";
import { EditorView } from "@codemirror/view";

import { publish, subscribe, TOPICS } from "../../bus/index.js";
import MarkdownEditor from "../../components/MarkdownEditor.vue";
import WysiwygEditorInner from "../../components/WysiwygEditorInner.vue";
import { registerPluginCommand } from "../../commands.js";
import { createCoreSettingsAdapters } from "../../coreSettingsAdapters.js";
import { initDispatcher } from "../../keybindings/dispatcher.js";
import { SESSION_ACTIONS } from "../../keybindings/editor-keymap.js";
import { isMac, platformKey } from "../../keybindings/keys.js";
import { ACTIONS, LAYERS } from "../../keybindings/layers.js";
import { effectiveBindings, removeCustomBinding, setCustomBinding, setLayer } from "../../keybindings/store.js";
import { sourceActionMap } from "../../sourceEditorActions.js";
import { wysiwygCommandMap } from "../../wysiwygEditorActions.js";
import { record, recordablePresses, reported } from "./recordable-keys.js";

const LINES = ["one", "two words", "three"];

// [key code, character, with Shift, on a Mac with Option, with Option and Shift]
const KEYS = [
  ...[..."1234567890"].map((c, i) => [c.charCodeAt(0), c, "!@#$%^&*()"[i], "¡™£¢∞§¶•ªº"[i], "⁄€‹›ﬁﬂ‡°·‚"[i]]),
  ...[..."abcdefghijklmnopqrstuvwxyz"].map((c, i) => [
    c.toUpperCase().charCodeAt(0), c, c.toUpperCase(),
    "å∫ç∂´ƒ©˙ˆ∆˚¬µ˜øπœ®ß†¨√∑≈¥Ω"[i], "ÅıÇÎ´Ï˝ÓˆÔ\uF8FFÒÂ˜Ø∏Œ‰Íˇ¨◊„˛Á¸"[i],
  ]),
  ...[";:", "=+", ",<", "-_", ".>", "/?", "`~"].map(([c, shifted], i) => [186 + i, c, shifted]),
  ...["[{", "\\|", "]}", "'\""].map(([c, shifted], i) => [219 + i, c, shifted]),
  ...[["Enter", 13], ["Tab", 9], ["Escape", 27]].map(([name, code]) => [code, name, name, name, name]),
];

/** The keydown for a shortcut written as in the layers ("Ctrl+Shift+K"). A key
 * that is not in the table is an error, so that no shortcut is skipped. */
export function keydownFor(shortcut) {
  const parts = shortcut.split("+"), name = parts.pop();
  const row = KEYS.find(([, plain, shifted]) => [plain, shifted].includes(name));
  const [ctrlKey, metaKey, altKey, shiftKey] = ["Ctrl", "Cmd", "Alt", "Shift"].map((m) => parts.includes(m));
  const [keyCode, plain, shifted, option, optionShifted] = row ?? [];
  // A Mac has its own characters for Option, and no Shift while Cmd is held.
  const key = isMac() && altKey
    ? shiftKey ? optionShifted : option
    : shiftKey && !(isMac() && metaKey) ? shifted : plain;
  if (!key) throw new Error(`No key for ${shortcut}`);
  return new KeyboardEvent("keydown", { key, keyCode, ctrlKey, metaKey, altKey, shiftKey, bubbles: true, cancelable: true });
}

afterEach(() => {
  setLayer("custom");
  removeCustomBinding(TOPICS.EDITOR_TOGGLE_BOLD);
  setLayer("obsidian");
});

const EDITORS = {
  source: {
    actions: sourceActionMap,
    async open() {
      const wrapper = mount(MarkdownEditor, { attachTo: document.body, props: { initialValue: LINES.join("\n") } });
      const view = EditorView.findFromDOM(wrapper.element.querySelector(".cm-editor"));
      view.dispatch({ selection: { anchor: 4, head: 7 } });
      return { target: view.contentDOM, text: () => wrapper.vm.getMarkdown(), close: () => wrapper.unmount() };
    },
  },
  rich: {
    actions: wysiwygCommandMap,
    async open() {
      const host = mount({
        components: { MilkdownProvider, WysiwygEditorInner },
        template: `<MilkdownProvider><WysiwygEditorInner :initial-value="text" /></MilkdownProvider>`,
        data: () => ({ text: LINES.join("\n\n") }),
      }, { attachTo: document.body });
      const target = await vi.waitFor(() => {
        const found = host.element.parentElement.querySelector(".ProseMirror");
        expect(found?.textContent).toContain("two words");
        return found;
      });
      const inner = host.findComponent(WysiwygEditorInner);
      return { target, text: () => inner.vm.getMarkdown(), close: () => host.unmount() };
    },
  },
};

/** What a press (or the action itself) does in a newly opened editor. */
async function outcome(editor, act) {
  const { target, text, close } = await editor.open();
  const events = [], releases = Object.keys(ACTIONS).map((topic) => subscribe(topic, () => events.push(topic)));
  try {
    act(target);
    await flushPromises();
    return { events, text: text() };
  } finally {
    for (const release of releases) release();
    close();
  }
}

/** The editor shortcuts that Settings lists for a keymap: [action, shortcut]. */
function listedShortcuts(id) {
  setLayer(id);
  return Object.entries(effectiveBindings())
    .filter(([action]) => ACTIONS[action].binding === "editor")
    .flatMap(([action, binding]) =>
      [binding, binding.alias].filter(Boolean).map((keys) => [action, platformKey(keys)]));
}

/** Record a shortcut for Bold as Settings does. */
function recordForBold(shortcut) {
  const settings = createCoreSettingsAdapters({
    getBrand: () => ({}), applyBrand() {}, writable: () => true,
    writeBrand: async () => ({}), readBrand: async () => ({}),
  });
  settings.startCapture(TOPICS.EDITOR_TOGGLE_BOLD);
  settings.captureKey(keydownFor(shortcut));
  settings.dispose();
}

/** `exceptions` names the listed shortcuts that cannot work on this platform. */
export function testEditorShortcuts(exceptions = []) {
  const custom = ["Ctrl+Shift+J", "Cmd+Shift+J", "Ctrl+Alt+Shift+J", "Shift+J", "Ctrl+Shift+!", "Ctrl+Shift+_"];
  const rows = [
    ...Object.keys(LAYERS).flatMap((id) => listedShortcuts(id).map((row) => [id, ...row])),
    ...custom.map((shortcut) => ["custom", TOPICS.EDITOR_TOGGLE_BOLD, shortcut]),
  ];
  describe.each(Object.keys(EDITORS))("%s editor", (name) => {
    const editor = EDITORS[name];
    const doable = rows.filter(([, action]) => SESSION_ACTIONS.has(action) || action in editor.actions);
    const works = ([id, , shortcut]) => !exceptions.includes(`${name}: ${id} ${shortcut}`);
    it.each(doable.filter(works))("%s: %s runs once on %s and nothing else does", async (id, action, shortcut) => {
      setLayer(id);
      if (id === "custom") recordForBold(shortcut);
      const event = keydownFor(shortcut);
      const pressed = await outcome(editor, (target) => target.dispatchEvent(event));
      const own = await outcome(editor, () => publish(action));
      expect(own.events).toEqual([action]);
      expect({ ...pressed, taken: event.defaultPrevented }).toEqual({ ...own, taken: true });
    });
  });
}

const PLUGIN_COMMAND = "plugin:sample:stamp";

/** App and plugin shortcuts beside typing, with the page's dispatcher and each
 * real editor's own keymap both listening. */
export function testTypedCharacters() {
  const altKey = true, ctrlKey = true, shiftKey = true, modifierAltGraph = true;
  // [custom shortcut, the event's key, key code and fields]
  const typed = isMac()
    ? [
      // A German keyboard, then a US one. Firefox adds AltGraph to Option.
      ["Alt+@", "@", 76, { altKey }],
      ["Alt+@", "@", 76, { altKey, modifierAltGraph }],
      ["Alt+L", "@", 76, { altKey }],
      ["Alt+Shift+L", "\uFB02", 76, { altKey, shiftKey }],
      ["Alt+\u0152", "\u0153", 81, { altKey }],
      ["Alt+Shift+\u0152", "\u0152", 81, { altKey, shiftKey }],
    ]
    : [
      // Chromium and Firefox report AltGr as AltGraph, without Ctrl and Alt.
      // The first is the built-in Ctrl+Alt+N on a Polish keyboard.
      ["Ctrl+Alt+Q", "\u0144", 78, { modifierAltGraph }],
      ["Ctrl+Alt+Q", "@", 81, { modifierAltGraph }],
      ["Ctrl+Alt+Shift+L", "\u0141", 76, { modifierAltGraph, shiftKey }],
    ];
  const pressed = isMac()
    ? [
      ["Ctrl+Alt+Q", "\u0153", 81, { ctrlKey, altKey }],
      ["Ctrl+Alt+Q", "\u0153", 81, { ctrlKey, altKey, modifierAltGraph }],
      ["Cmd+J", "j", 74, { metaKey: true }],
      ["Alt+Enter", "Enter", 13, { altKey }],
    ]
    : [
      ["Ctrl+Alt+Q", "q", 81, { ctrlKey, altKey }],
      ["Alt+L", "l", 76, { altKey }],
      ["Alt+Shift+L", "L", 76, { altKey, shiftKey }],
      ["Alt+Enter", "Enter", 13, { altKey }],
    ];
  const actions = [TOPICS.APP_OPEN_SETTINGS, PLUGIN_COMMAND];
  const rows = (keys) => actions.flatMap((action) => keys.map((row) => [action, ...row]));

  describe.each(Object.keys(EDITORS))("typing in the %s editor", (name) => {
    let ran = [];
    beforeAll(() => {
      initDispatcher();
      const release = registerPluginCommand("sample", { id: "stamp", label: "Stamp", target: "browser" }, () => ran.push(PLUGIN_COMMAND));
      return release;
    });
    afterEach(() => {
      setLayer("custom");
      actions.forEach(removeCustomBinding);
      setLayer("obsidian");
    });

    async function press(event) {
      ran = [];
      const { events } = await outcome(EDITORS[name], (target) => {
        // A browser says so for every editor; jsdom does not know it.
        Object.defineProperty(target, "isContentEditable", { value: true });
        target.dispatchEvent(event);
      });
      return { ran: [...events, ...ran], taken: event.defaultPrevented };
    }
    function bind(action, shortcut) {
      setLayer("custom");
      setCustomBinding(action, { mac: shortcut, other: shortcut });
    }

    it.each(rows(typed))("%s on %s leaves the character %s", async (action, shortcut, ...event) => {
      bind(action, shortcut);
      expect(await press(reported(...event))).toEqual({ ran: [], taken: false });
    });
    it.each(rows(pressed))("%s on %s runs once", async (action, shortcut, ...event) => {
      bind(action, shortcut);
      expect(await press(reported(...event))).toEqual({ ran: [action], taken: true });
    });
    it.each([["n", 78, TOPICS.APP_NEW_NOTE], ["h", 72, TOPICS.APP_GO_HOME]])(
      "the built-in Ctrl+Alt+%s runs once",
      async (key, keyCode, action) => {
        expect(await press(reported(key, keyCode, { ctrlKey, altKey }))).toEqual({ ran: [action], taken: true });
      },
    );
  });
}

/** Every recordable key in each real editor, recorded for an editor action and
 * for an app action. One editor takes them all: a shortcut leaves no text. */
export function testRecordedShortcuts() {
  const actions = [TOPICS.EDITOR_TOGGLE_BOLD, TOPICS.EDITOR_EXIT_EDIT, TOPICS.APP_OPEN_SETTINGS];
  it.each(Object.keys(EDITORS))("every recordable key runs once in the %s editor, and an app shortcut never while it types", async (name) => {
    initDispatcher();
    const events = [], releases = Object.keys(ACTIONS).map((topic) => subscribe(topic, () => events.push(topic)));
    const { target, close } = await EDITORS[name].open();
    Object.defineProperty(target, "isContentEditable", { value: true });
    const seen = [], expected = [];
    try {
      for (const action of actions) {
        for (const { press, types, inField } of recordablePresses()) {
          const app = ACTIONS[action].binding === "app";
          // Editor actions keep any key that was recorded for them; only those
          // that type nothing are promised here.
          if (types && !app) continue;
          // The editor's own default may take a key that the app leaves.
          if (!types && app && !inField) continue;
          const { stored } = record(action, press), event = reported(...press);
          target.dispatchEvent(event);
          const label = `${action} ${stored} from ${JSON.stringify(press)}`;
          seen.push([label, events.splice(0), event.defaultPrevented]);
          expected.push([label, types ? [] : [action], !types]);
        }
        setLayer("custom");
        removeCustomBinding(action);
      }
    } finally {
      close();
      for (const release of releases) release();
    }
    expect(seen).toEqual(expected);
    expect(seen.length).toBeGreaterThan(800);
  }, 60000);
}
