// A shortcut that Settings records and shows must run: every recordable key,
// recorded with a browser's event and pressed again with the same one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { subscribe, TOPICS } from "../bus/index.js";
import { registerPluginCommand } from "../commands.js";
import { initDispatcher } from "../keybindings/dispatcher.js";
import { effectiveBindings, removeCustomBinding, setCustomBinding, setLayer } from "../keybindings/store.js";
import { record, recordablePresses, reported } from "./helpers/recordable-keys.js";

const PLUGIN_COMMAND = "plugin:sample:stamp";
const ACTIONS = [TOPICS.APP_OPEN_SETTINGS, PLUGIN_COMMAND];

describe.each(["MacIntel", "Win32", "Linux x86_64"])("recorded shortcuts on %s", (platform) => {
  let events, field, releases;
  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    events = [];
    field = document.body.appendChild(document.createElement("input"));
    releases = [TOPICS.APP_OPEN_SETTINGS, TOPICS.APP_GO_HOME, TOPICS.APP_NEW_NOTE].map((action) =>
      subscribe(action, () => events.push(action)));
    releases.push(registerPluginCommand(
      "sample", { id: "stamp", label: "Stamp", target: "browser" }, () => events.push(PLUGIN_COMMAND),
    ));
    initDispatcher();
  });
  afterEach(() => {
    setLayer("custom");
    for (const action of [...ACTIONS, TOPICS.APP_GO_HOME, TOPICS.APP_NEW_NOTE]) removeCustomBinding(action);
    setLayer("obsidian");
    field.remove();
    for (const release of releases) release();
    vi.restoreAllMocks();
  });

  async function press(target, keys) {
    const event = reported(...keys);
    target.dispatchEvent(event);
    if (!event.defaultPrevented && keys[0].length === 1) {
      const typed = new KeyboardEvent("keypress", { key: keys[0], bubbles: true, cancelable: true, ...keys[2] });
      Object.defineProperty(typed, "which", { value: keys[0].charCodeAt(0) });
      target.dispatchEvent(typed);
    }
    await Promise.resolve();
    return { ran: events.splice(0), taken: event.defaultPrevented };
  }

  it.each(ACTIONS)("every recordable key runs %s once, and never while it types", async (action) => {
    const seen = [], expected = [];
    for (const { press: keys, inField } of recordablePresses()) {
      const { stored } = record(action, keys);
      const name = `${stored} from ${JSON.stringify(keys)}`;
      const once = { ran: [action], taken: true };
      seen.push([name, await press(document.body, keys), await press(field, keys)]);
      expected.push([name, once, inField ? once : { ran: [], taken: false }]);
    }
    expect(seen).toEqual(expected);
    expect(seen.length).toBeGreaterThan(400);
  });

  it("shortcuts stored by earlier versions run as they are", async () => {
    const seen = [], expected = [];
    setLayer("custom");
    for (const { press: keys } of recordablePresses()) {
      // Earlier versions stored the character, also with Option, and no dead key.
      const [key, , held] = keys;
      if (key === "Dead") continue;
      const stored = [
        held.ctrlKey && "Ctrl", held.metaKey && "Cmd", held.altKey && "Alt", held.shiftKey && "Shift",
        key.length === 1 ? key.toUpperCase() : key,
      ].filter(Boolean).join("+");
      setCustomBinding(TOPICS.APP_OPEN_SETTINGS, { mac: stored, other: stored });
      seen.push([stored, await press(document.body, keys)]);
      expected.push([stored, { ran: [TOPICS.APP_OPEN_SETTINGS], taken: true }]);
    }
    expect(seen).toEqual(expected);
  });

  it("the shortcut recorded last wins over an older one on the same key", async () => {
    const keys = ["j", 74, { ctrlKey: true }];
    record(TOPICS.APP_GO_HOME, keys);
    setCustomBinding(TOPICS.APP_OPEN_SETTINGS, { mac: "Ctrl+J", other: "Ctrl+J" });
    expect(await press(document.body, keys)).toEqual({ ran: [TOPICS.APP_OPEN_SETTINGS], taken: true });
    setCustomBinding(TOPICS.APP_GO_HOME, { mac: "Ctrl+J", other: "Ctrl+J" });
    expect(await press(document.body, keys)).toEqual({ ran: [TOPICS.APP_GO_HOME], taken: true });
  });

  it.runIf(platform === "MacIntel")("a new Ctrl+Option shortcut wins over one stored by its character", async () => {
    // Earlier versions stored Ctrl+Option+H as "Ctrl+Alt+\u02D9".
    const keys = ["\u02D9", 72, { ctrlKey: true, altKey: true }];
    const old = { mac: "Ctrl+Alt+\u02D9", other: "Ctrl+Alt+\u02D9" };
    setLayer("custom");
    setCustomBinding(TOPICS.APP_OPEN_SETTINGS, old);
    expect(await press(document.body, keys)).toEqual({ ran: [TOPICS.APP_OPEN_SETTINGS], taken: true });
    expect(record(TOPICS.APP_NEW_NOTE, keys).stored).toBe("Ctrl+Alt+H");
    expect(await press(document.body, keys)).toEqual({ ran: [TOPICS.APP_NEW_NOTE], taken: true });
    setCustomBinding(TOPICS.APP_OPEN_SETTINGS, old);
    expect(await press(document.body, keys)).toEqual({ ran: [TOPICS.APP_OPEN_SETTINGS], taken: true });
  });

  it("a newer shortcut on another key does not take a character's own", async () => {
    // French: "&" is on the key of the "1", which the numeric keypad has too.
    const ampersand = ["&", 49, { ctrlKey: true }], keypad = ["1", 97, { ctrlKey: true }];
    record(TOPICS.APP_OPEN_SETTINGS, ampersand);
    record(TOPICS.APP_NEW_NOTE, keypad);
    expect([await press(document.body, ampersand), await press(document.body, keypad)]).toEqual([
      { ran: [TOPICS.APP_OPEN_SETTINGS], taken: true },
      { ran: [TOPICS.APP_NEW_NOTE], taken: true },
    ]);
  });

  it("refuses a key that cannot be a shortcut and waits for another", () => {
    const action = TOPICS.APP_OPEN_SETTINGS;
    const refused = { stored: undefined, capturing: action, message: "This key can't be a shortcut. Press another one." };
    expect(record(action, ["Dead", 220, {}])).toEqual(refused);
    expect(record(action, ["Dead", 69, { altKey: true }])).toEqual(refused);
    expect(record(action, ["F5", 116, { ctrlKey: true }])).toEqual(refused);
    // A modifier alone is the start of a shortcut.
    expect(record(action, ["Shift", 16, { shiftKey: true }])).toEqual({ ...refused, message: "" });
    expect(record(action, ["j", 74, { ctrlKey: true }])).toEqual({ stored: "Ctrl+J", capturing: null, message: "" });
    expect(effectiveBindings()[action]).toEqual({ mac: "Ctrl+J", other: "Ctrl+J" });
  });
});
