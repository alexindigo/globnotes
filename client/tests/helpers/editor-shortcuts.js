// Every editor shortcut of every keymap, pressed in both real editors as a US
// keyboard reports it. CodeMirror and ProseMirror read the platform once, when
// they load, so each platform needs its own test file, which sets
// navigator.platform before it imports this one.
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { MilkdownProvider } from "@milkdown/vue";
import { EditorView } from "@codemirror/view";

import { publish, subscribe, TOPICS } from "../../bus/index.js";
import MarkdownEditor from "../../components/MarkdownEditor.vue";
import WysiwygEditorInner from "../../components/WysiwygEditorInner.vue";
import { createCoreSettingsAdapters } from "../../coreSettingsAdapters.js";
import { SESSION_ACTIONS } from "../../keybindings/editor-keymap.js";
import { isMac, platformKey } from "../../keybindings/keys.js";
import { ACTIONS, LAYERS } from "../../keybindings/layers.js";
import { effectiveBindings, removeCustomBinding, setLayer } from "../../keybindings/store.js";
import { sourceActionMap } from "../../sourceEditorActions.js";
import { wysiwygCommandMap } from "../../wysiwygEditorActions.js";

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
