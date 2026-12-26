// The command palette offers the editors' actions only where they can work.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";

import { TOPICS } from "../bus/index.js";
import { commandRegistry } from "../commands.js";
import CommandPalettePanel from "../components/CommandPalettePanel.vue";
import MarkdownEditor from "../components/MarkdownEditor.vue";
import WysiwygEditor from "../components/WysiwygEditor.vue";
import { mountEditor, RICH_ACTIONS, SOURCE_ACTIONS } from "../mountedEditor.js";

vi.mock("../api.js", async (original) => ({ ...await original(), getPlugins: async () => [] }));

const wrappers = [];
afterEach(() => { for (const wrapper of wrappers.splice(0)) wrapper.unmount(); });
const show = (component) => {
  const wrapper = mount(component, { props: { initialValue: "one" }, attachTo: document.body });
  wrappers.push(wrapper);
  return wrapper;
};
const offered = () => {
  const palette = mount(CommandPalettePanel);
  const labels = palette.findAll("li").map((row) => row.find("span").text());
  palette.unmount();
  return labels;
};
const labelsWithout = (missing) =>
  commandRegistry.value.filter(({ id }) => !missing(id)).map(({ label }) => label).sort();
const ofEditors = (id) => SOURCE_ACTIONS.has(id) || RICH_ACTIONS.has(id);

describe("the palette", () => {
  it("offers Find in note in the source editor and not in the rich one", async () => {
    const source = show(MarkdownEditor);
    expect(offered().sort()).toEqual(labelsWithout((id) => ofEditors(id) && !SOURCE_ACTIONS.has(id)));
    expect(offered()).toContain("Find in note");
    source.unmount();
    wrappers.pop();
    show(WysiwygEditor);
    expect(offered().sort()).toEqual(labelsWithout((id) => id === TOPICS.EDITOR_FIND));
  });
  it("offers no editor action without an editor, and keeps the others", () => {
    expect(offered().sort()).toEqual(labelsWithout(ofEditors));
    expect(offered()).toEqual(expect.arrayContaining(["Edit / view note", "Save note", "Open settings"]));
  });
  it("an editor that goes late does not take the next one's actions along", () => {
    const first = mountEditor(SOURCE_ACTIONS), second = mountEditor(RICH_ACTIONS);
    first();
    expect(offered()).toContain("Toggle bold");
    second();
    expect(offered()).not.toContain("Toggle bold");
  });
});
