import { vi } from "vitest";
import { testEditorShortcuts, testRecordedShortcuts, testTypedCharacters } from "./helpers/editor-shortcuts.js";

vi.mock("../api.js", async (original) => ({ ...await original(), getPlugins: async () => [] }));
// Only the key's way to the action is tested here, not the action itself.
vi.mock("../components/milkdown-commands.js", async (original) => ({ ...await original(), callCommand: () => true }));
vi.hoisted(() => {
  Object.defineProperty(navigator, "platform", { value: "MacIntel" });
});

// Option+S types a character on a Mac, and CodeMirror then looks up only that.
testEditorShortcuts(["source: vscode-lite Alt+S", "source: vscode-lite Alt+C"]);
testTypedCharacters();
testRecordedShortcuts();
