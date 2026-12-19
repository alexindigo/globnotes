// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { Editor, rootCtx, defaultValueCtx, editorViewCtx, serializerCtx } from "@milkdown/core";
import { commonmark } from "@milkdown/preset-commonmark";
import { gfm } from "@milkdown/preset-gfm";
import { history } from "@milkdown/plugin-history";
import { replaceAll } from "@milkdown/utils";
import { parse as parseYaml } from "yaml";
import { losslessFrontmatter } from "../../tests/helpers/frontmatter_fixture.ts";
import { createEditorPluginReaders } from "../api.js";
import { callCommand } from "../components/milkdown-commands.js";
import { boundedMilestone } from "./helpers/bounded-milestone.js";

import {
  extractFrontmatter,
  frontmatterDocSchema,
  frontmatterFallbackView,
  frontmatterRemark,
  frontmatterSchema,
} from "../frontmatter-node.js";
// The real dual-mode client module (exactly what the loader imports).
import clientPlugins, { createEditorPlugins, createTagRequestOwner } from "../../plugins/globnotes-properties/client.js";

const ownedEditors = new Map();

async function destroyEditor(editor) {
  const mount = ownedEditors.get(editor);
  try {
    await editor.destroy();
  } finally {
    mount?.remove();
    ownedEditors.delete(editor);
  }
}

afterEach(async () => {
  await Promise.all([...ownedEditors.keys()].map(destroyEditor));
});

async function makeEditor(initialValue, readers) {
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  const editor = Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, mount);
      ctx.set(defaultValueCtx, initialValue);
    })
    .use(commonmark)
    .use(gfm)
    .use(history)
    .use(frontmatterRemark)
    .use(frontmatterSchema)
    .use(frontmatterDocSchema)
    .use(frontmatterFallbackView)
    // The contract's spread order: client modules LAST (their $view
    // overrides the core fallback view).
    .use(readers ? createEditorPlugins(readers) : clientPlugins);
  ownedEditors.set(editor, mount);
  await editor.create();
  const view = editor.action((ctx) => ctx.get(editorViewCtx));
  const getMarkdown = () =>
    editor.action((ctx) => ctx.get(serializerCtx)(view.state.doc));
  return { editor, view, getMarkdown };
}

describe("globnotes-properties client half", () => {
  it("exports an array of plugin factories (the contract)", () => {
    expect(Array.isArray(clientPlugins)).toBe(true);
    expect(clientPlugins.length).toBeGreaterThan(0);
    for (const factory of clientPlugins) {
      expect(typeof factory).toBe("function");
    }
  });

  it("overrides the core fallback view with the interactive panel", async () => {
    const { view } = await makeEditor("---\ntitle: hello\ntags: [a, b]\n---\n\nbody\n");
    expect(view.dom.querySelector(".properties-panel")).toBeTruthy();
    expect(view.dom.querySelector(".frontmatter-fallback")).toBeNull();
    const rows = view.dom.querySelectorAll(".properties-row");
    expect(rows.length).toBe(2);
    const titleInput = view.dom.querySelector('.properties-row[data-key="title"] .properties-value-input');
    expect(titleInput?.value).toBe("hello");
    const chips = [...view.dom.querySelectorAll(".properties-chip > span")].map(
      (c) => c.textContent,
    );
    expect(chips).toEqual(["a", "b"]);
  });

  it("edits dispatch through the node and serialize back to YAML", async () => {
    const { view, getMarkdown } = await makeEditor("---\ntitle: hello\n---\n\nbody\n");
    const titleInput = view.dom.querySelector(
      '.properties-row[data-key="title"] .properties-value-input',
    );
    titleInput.value = "edited title";
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));
    const out = getMarkdown();
    expect(out).toContain("title: edited title");
    expect(out).toContain("---");
    expect(out).not.toContain("hello");
  });

  it("removes chips via × and round-trips", async () => {
    const { view, getMarkdown } = await makeEditor(
      "---\ntags: [one, two]\n---\n\nbody\n",
    );
    const chipRemoves = [...view.dom.querySelectorAll(".properties-chip-remove")];
    expect(chipRemoves.length).toBe(2);
    chipRemoves[0].click();
    expect(getMarkdown()).toContain("tags:\n- two");
  });

  it("shows the empty-state affordance and creates the block at position 0", async () => {
    const { editor, view, getMarkdown } = await makeEditor("# just a note\n");
    expect(view.dom.querySelector(".properties-panel")).toBeNull();
    const button = view.dom.querySelector(".properties-empty .properties-add");
    expect(button).toBeTruthy();
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    const first = view.state.doc.firstChild;
    expect(first.type.name).toBe("frontmatter");
    expect(getMarkdown()).toMatch(/^---\n\n---/);
    // Panel appears for the new block.
    expect(view.dom.querySelector(".properties-panel")).toBeTruthy();
    void editor;
  });

  it("external content transfer re-parses the panel (mode-toggle path)", async () => {
    const { editor, view } = await makeEditor("---\ntitle: one\n---\n\nbody\n");
    editor.action(replaceAll("---\ntitle: two\n---\n\nbody\n"));
    const titleInput = view.dom.querySelector(
      '.properties-row[data-key="title"] .properties-value-input',
    );
    expect(titleInput?.value).toBe("two");
  });
});

function setPropertyInput(view, key, value, selector = ".properties-value-input") {
  const input = view.dom.querySelector(`.properties-row[data-key="${key}"] ${selector}`);
  expect(input).toBeTruthy();
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return input;
}

function expectFrontmatter(fixture, expected) {
  expect(fixture.view.state.doc.firstChild.attrs.value).toBe(expected);
  const serialized = extractFrontmatter(fixture.getMarkdown()).yaml;
  expect(serialized).toBe(expected);
  expect(parseYaml(serialized)).toEqual(parseYaml(expected));
}

describe("Properties source document custody", () => {
  it("keeps untouched bytes and YAML meaning across repeated edits, reset and mode transfer", async () => {
    const fixture = await makeEditor(`---\n${losslessFrontmatter}\n---\n\nbody\n`);
    expectFrontmatter(fixture, losslessFrontmatter);
    for (const title of ["First edit", "Second: # title", "Original title"]) {
      setPropertyInput(fixture.view, "title", title);
      const spelling = title === "Second: # title" ? JSON.stringify(title) : title;
      const expected = losslessFrontmatter.replace("Original title", spelling);
      expectFrontmatter(fixture, expected);
      expect(parseYaml(fixture.view.state.doc.firstChild.attrs.value)).toEqual({
        ...parseYaml(losslessFrontmatter), title,
      });
    }
    fixture.editor.action(replaceAll(fixture.getMarkdown()));
    setPropertyInput(fixture.view, "title", "After mode transfer");
    expectFrontmatter(fixture, losslessFrontmatter.replace("Original title", "After mode transfer"));
  });

  it("renames a key without rebuilding its opaque value or its neighboring entries", async () => {
    const fixture = await makeEditor(`---\n${losslessFrontmatter}\n---\n\nbody\n`);
    setPropertyInput(fixture.view, "mapping", "renamed mapping", ".properties-key-input");
    const expected = losslessFrontmatter.replace("mapping:", "renamed mapping:");
    expectFrontmatter(fixture, expected);
    setPropertyInput(fixture.view, "title", "After rename");
    expectFrontmatter(fixture, expected.replace("Original title", "After rename"));
  });

  it("adds a property and mutates chips while retaining the original source document", async () => {
    const fixture = await makeEditor(`---\n${losslessFrontmatter}\n---\n\nbody\n`);
    const custom = fixture.view.dom.querySelector('[aria-label="custom property name"]');
    custom.value = "extra";
    custom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    setPropertyInput(fixture.view, "extra", "new value");
    expectFrontmatter(fixture, losslessFrontmatter + "extra: new value\n");
    const chip = fixture.view.dom.querySelector('.properties-row[data-key="tags"] .properties-chip-input');
    chip.value = "third";
    chip.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const expected = losslessFrontmatter.replace("tags: [one, 'two words']", "tags:\n- one\n- 'two words'\n- third") + "extra: new value\n";
    expectFrontmatter(fixture, expected);
    fixture.view.dom.querySelector('[aria-label="remove third"]').click();
    expectFrontmatter(fixture, expected.replace("\n- third", ""));
  });

  it("writes re-added chips from the latest serialized edit", async () => {
    const source = 'tags: ["a\\u0041", "a\\u004b"] # chips\ntitle: original';
    const fixture = await makeEditor(`---\n${source}\n---\n\nbody\n`);
    const { input } = tagMenu(fixture.view);
    fixture.view.dom.querySelector('[aria-label="remove aA"]').click();
    expectFrontmatter(fixture, 'tags: # chips\n- "a\\u004b"\ntitle: original');

    input.value = "aA";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expectFrontmatter(fixture, 'tags: # chips\n- "a\\u004b"\n- aA\ntitle: original');
    expect(tagMenu(fixture.view).input).toBe(input);
  });

  it("keeps an active raw editor through successive source snapshots", async () => {
    const source = "mapping: {one: two}\ntitle: original";
    const fixture = await makeEditor(`---\n${source}\n---\n\nbody\n`);
    const raw = setPropertyInput(fixture.view, "mapping", " unfinished");
    expectFrontmatter(fixture, "mapping: unfinished\ntitle: original");
    expect(setPropertyInput(fixture.view, "mapping", " {three: four}\n")).toBe(raw);
    expectFrontmatter(fixture, "mapping: {three: four}\n\ntitle: original");
    expect(setPropertyInput(fixture.view, "mapping", " {three: four}\n# comment")).toBe(raw);
    raw.dispatchEvent(new Event("blur"));
    expect(raw.value).toBe(" {three: four}");
    setPropertyInput(fixture.view, "title", "edited");
    expectFrontmatter(fixture, "mapping: {three: four}\n# comment\ntitle: edited");
    setPropertyInput(fixture.view, "mapping", " {five: six}");
    expectFrontmatter(fixture, "mapping: {five: six}\n# comment\ntitle: edited");
  });

  it("keeps blank-separated block list items editable as chips", async () => {
    const source = "title: original # keep\n# before tags\ntags:\n- one\n\n- two\n# after tags\nsummary: |\n  keep this\n";
    const fixture = await makeEditor(`---\n${source}\n---\n\nbody\n`);
    const row = fixture.view.dom.querySelector('.properties-row[data-key="tags"]');
    expect([...row.querySelectorAll(".properties-chip > span")].map(chip => chip.textContent)).toEqual(["one", "two"]);
    setPropertyInput(fixture.view, "title", "changed");
    const changedTitle = source.replace("title: original", "title: changed");
    expectFrontmatter(fixture, changedTitle);

    const { input } = tagMenu(fixture.view);
    input.value = "three";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expectFrontmatter(fixture, changedTitle.replace("- one\n\n- two", "- one\n- two\n- three"));
  });

  it("shows a complete comment-separated sequence without chip controls", async () => {
    const source = "tags:\n- one\n# keep\n- two\ntitle: original";
    const fixture = await makeEditor(`---\n${source}\n---\n\nbody\n`);
    const row = fixture.view.dom.querySelector('.properties-row[data-key="tags"]');
    expect(row.querySelector("textarea").value).toBe("\n- one\n# keep\n- two");
    expect(row.querySelector(".properties-chip-remove")).toBeNull();
    setPropertyInput(fixture.view, "title", "edited");
    expectFrontmatter(fixture, source.replace("original", "edited"));
  });

  it("keeps escaped multiline scalars and keys in source mode across neighboring edits", async () => {
    const source = 'title: "first\\nsecond"\n"first\\rsecond": value\nstatus: live';
    const fixture = await makeEditor(`---\n${source}\n---\n\nbody\n`);
    const rows = [...fixture.view.dom.querySelectorAll(".properties-row")];
    expect(rows.map(row => row.querySelector(".properties-key-input").value)).toEqual(["status"]);
    expectFrontmatter(fixture, source);
    setPropertyInput(fixture.view, "status", "edited");
    expectFrontmatter(fixture, source.replace("status: live", "status: edited"));
  });

  it("disables Add property for a flow root and enables it after a source edit to a block mapping", async () => {
    const source = "{title: original}";
    const fixture = await makeEditor(`---\n${source}\n---\n\nbody\n`);
    const button = fixture.view.dom.querySelector(".properties-add");
    expect(button.disabled).toBe(true);
    expect(fixture.view.dom.querySelector(".properties-add-wrap").textContent).toMatch(/source mode/i);
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(fixture.view.dom.querySelector('[aria-label="custom property name"]')).toBeNull();
    expectFrontmatter(fixture, source);

    fixture.editor.action(replaceAll("---\ntitle: x\n...\n\n---\n\nbody\n"));
    expect(fixture.view.dom.querySelector(".properties-add").disabled).toBe(false);
    const custom = fixture.view.dom.querySelector('[aria-label="custom property name"]');
    custom.value = "extra";
    custom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expectFrontmatter(fixture, 'title: x\nextra: ""\n...\n');
  });

  it("displays and edits plain property keys starting with YAML indicators", async () => {
    const source = "# before\n-priority: high # keep\n?review: pending\nsummary: |\n  keep this\n";
    const fixture = await makeEditor(`---\n${source}\n---\n\nbody\n`);
    for (const [key, value] of [["-priority", "high"], ["?review", "pending"]]) {
      const row = fixture.view.dom.querySelector(`.properties-row[data-key="${key}"]`);
      expect(row?.querySelector(".properties-key-input").value).toBe(key);
      expect(row.querySelector(".properties-value-input").value).toBe(value);
    }
    setPropertyInput(fixture.view, "-priority", "low");
    setPropertyInput(fixture.view, "?review", "ready");
    expectFrontmatter(fixture, source.replace("-priority: high", "-priority: low").replace("?review: pending", "?review: ready"));
  });

  it("edits and adds properties after a colon-bearing key without adding a blank line before the fence", async () => {
    const source = "og:title: social\ntitle: original";
    const fixture = await makeEditor(`---\n${source}\n---\n\nbody\n`);
    const button = fixture.view.dom.querySelector(".properties-add");
    expect(button.disabled).toBe(false);
    setPropertyInput(fixture.view, "title", "edited");
    const custom = fixture.view.dom.querySelector('[aria-label="custom property name"]');
    custom.value = "extra";
    custom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const expected = 'og:title: social\ntitle: edited\nextra: ""';
    expectFrontmatter(fixture, expected);
    expect(fixture.getMarkdown()).toContain(`---\n${expected}\n---`);
  });

  it("adopts external removal and undo as new document custody before the next edit", async () => {
    const fixture = await makeEditor(`---\n${losslessFrontmatter}\n---\n\nbody\n`);
    setPropertyInput(fixture.view, "title", "Undo this");
    callCommand(fixture.editor, "undo");
    expectFrontmatter(fixture, losslessFrontmatter);
    expect(fixture.view.dom.querySelector('.properties-row[data-key="title"] input.properties-value-input').value).toBe("Original title");
    const external = losslessFrontmatter.replace("mapping: {enabled: true, count: 7}\n", "");
    fixture.editor.action(replaceAll(`---\n${external}\n---\n\nbody\n`));
    expect(fixture.view.dom.querySelector('.properties-row[data-key="mapping"]')).toBeNull();
    setPropertyInput(fixture.view, "title", "After external removal");
    expectFrontmatter(fixture, external.replace("Original title", "After external removal"));
  });

  it("keeps CRLF inside the node through title edits", async () => {
    const fixture = await makeEditor("---\ntitle: initial\n---\n\nbody\n");
    const source = losslessFrontmatter.replaceAll("\n", "\r\n");
    fixture.view.dispatch(fixture.view.state.tr.setNodeMarkup(0, undefined, { value: source }));
    setPropertyInput(fixture.view, "title", "CRLF edit");
    expectFrontmatter(fixture, source.replace("Original title", "CRLF edit"));
  });

  it("destroys the editor before reopening its serialized document", async () => {
    const fixture = await makeEditor(`---\n${losslessFrontmatter}\n---\n\nbody\n`);
    setPropertyInput(fixture.view, "title", "Reopened title");
    const markdown = fixture.getMarkdown();
    await destroyEditor(fixture.editor);
    expect(fixture.view.isDestroyed).toBe(true);
    expect(fixture.view.dom.isConnected).toBe(false);
    const reopened = await makeEditor(markdown);
    expectFrontmatter(reopened, losslessFrontmatter.replace("Original title", "Reopened title"));
    expect(reopened.view.dom.querySelector('.properties-row[data-key="title"] .properties-value-input').value).toBe("Reopened title");
  });
});

// Chip-add / autocomplete affordance (the concilium dissolve pins): the
// adder is built ONCE per tags row — construction attaches the input and
// menu, re-renders REUSE the same nodes, never rebuild them.
describe("chip-add affordance", () => {
  const SRC = "---\ntitle: hello\ntags: [alpha, beta]\n---\n\nbody\n";
  const tagsRow = (view) =>
    view.dom.querySelector('.properties-row[data-key="tags"]');

  it("mounts the adder input and menu on initial render (menu hidden)", async () => {
    const { view } = await makeEditor(SRC);
    const row = tagsRow(view);
    const input = row.querySelector(".properties-chip-adder .properties-chip-input");
    expect(input).toBeTruthy();
    const menu = row.querySelector(".properties-chip-adder .properties-menu");
    expect(menu).toBeTruthy();
    expect(menu.hidden).toBe(true);
  });

  it("focus surfaces vault tag suggestions, filtering existing tags", async () => {
    const request = vi.fn().mockResolvedValue(tagsResponse(["alpha", "beta", "vaulttag", "othertag"]));
    const { view } = await makeEditor(SRC, createEditorPluginReaders({ current: () => true, request }));
    const { input, menu } = tagMenu(view);
    input.focus();
    await flushPromises();
    expect(menu.hidden).toBe(false);
    expect(menuItems(menu)).toEqual(["vaulttag", "othertag"]);
    expect(request.mock.calls).toEqual([["/_/api/tags"]]);
  });

  it("retries after the legacy tags endpoint returns a non-OK response", async () => {
    const request = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(tagsResponse(["fresh"]));
    const { view } = await makeEditor(SRC, createEditorPluginReaders({ current: () => true, request }));
    const { input, menu } = tagMenu(view);
    input.focus();
    await flushPromises();
    expect([menu.hidden, menuItems(menu)]).toEqual([true, []]);
    input.blur();
    input.focus();
    await flushPromises();
    expect([menu.hidden, menuItems(menu)]).toEqual([false, ["fresh"]]);
    expect(request.mock.calls).toEqual([["/_/api/tags"], ["/_/api/tags"]]);
  });

  it("keeps held A's tags out of its retired menu and B's same-path menu", async () => {
    const enteredA = Promise.withResolvers();
    const replyA = Promise.withResolvers();
    const completedA = Promise.withResolvers();
    const enteredB = Promise.withResolvers();
    const completedB = Promise.withResolvers();
    const calls = [];
    let active = "A";
    function readers(id, entered, completion, data) {
      const current = () => active === id;
      const port = createEditorPluginReaders({
        current,
        vault: {
          current,
          read(path) {
            calls.push([id, path]);
            entered.resolve();
            return data;
          },
        },
      });
      function readTags() {
        const result = port.readTags();
        completion.resolve(result);
        return result;
      }
      return { readTags };
    }

    const a = await makeEditor(SRC, readers("A", enteredA, completedA, replyA.promise));
    const menuA = tagMenu(a.view);
    menuA.input.focus();
    await boundedMilestone(enteredA.promise, "vault A tag read");
    expect([active, menuA.menu.hidden, calls]).toEqual(["A", true, [["A", "tags"]]]);

    active = "B";
    // Keep A mounted so the old reader's delivery remains observable.
    const b = await makeEditor(SRC, readers("B", enteredB, completedB, ["b-only"]));
    const menuB = tagMenu(b.view);
    menuB.input.focus();
    await boundedMilestone(enteredB.promise, "vault B tag read");
    expect(await boundedMilestone(completedB.promise, "vault B tag result")).toEqual(["b-only"]);
    replyA.resolve(["a-only"]);
    expect(await boundedMilestone(completedA.promise, "retired vault A tag result")).toEqual([]);
    await flushPromises();
    expect([menuItems(menuA.menu), menuA.menu.hidden, menuItems(menuB.menu), menuB.menu.hidden, calls]).toEqual([
      [], true, ["b-only"], false, [["A", "tags"], ["B", "tags"]],
    ]);
  });

  it("Enter adds the typed item; markdown and adder survive the re-render", async () => {
    const { view, getMarkdown } = await makeEditor(SRC);
    const input = tagsRow(view).querySelector(".properties-chip-input");
    input.value = "fresh-tag";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(getMarkdown()).toContain("fresh-tag");
    // The adder is still mounted after the re-render.
    expect(tagsRow(view).querySelector(".properties-chip-input")).toBeTruthy();
  });

  it("re-renders REUSE the same adder node (identity pin)", async () => {
    const { view, getMarkdown } = await makeEditor(SRC);
    const adder = tagsRow(view).querySelector(".properties-chip-adder");
    // Add: Enter on the typed input.
    const input = tagsRow(view).querySelector(".properties-chip-input");
    input.value = "fresh-tag";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(tagsRow(view).querySelector(".properties-chip-adder")).toBe(adder);
    // Remove: the × on a chip (now chipFor-built) re-renders again.
    const chip = [...tagsRow(view).querySelectorAll(".properties-chip")].find((c) =>
      c.textContent.startsWith("fresh-tag"),
    );
    chip.querySelector(".properties-chip-remove").click();
    expect(getMarkdown()).not.toContain("fresh-tag");
    expect(tagsRow(view).querySelector(".properties-chip-adder")).toBe(adder);
  });
});

function heldTags() {
  let resolve;
  let reject;
  const promise = new Promise((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

describe("tag request owner", () => {
  it("keeps separate menus live and ignores an obsolete failure", async () => {
    const old = heldTags();
    const current = heldTags();
    const neighbor = heldTags();
    const owner = createTagRequestOwner(vi.fn().mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise).mockReturnValueOnce(neighbor.promise));
    const menu = owner.createMenu(vi.fn());
    const otherMenu = owner.createMenu(vi.fn());
    const deliver = vi.fn();
    const otherDeliver = vi.fn();
    const obsolete = menu.request(deliver);
    const latest = menu.request(deliver);
    const other = otherMenu.request(otherDeliver);
    current.resolve(["current"]);
    await latest;
    old.reject(new Error("obsolete failure"));
    await obsolete;
    expect(deliver.mock.calls).toEqual([[["current"]]]);
    menu.dispose();
    neighbor.resolve(["neighbor"]);
    await other;
    expect(otherDeliver).toHaveBeenCalledWith(["neighbor"]);
    owner.dispose();
  });

  it("delivers only the latest request, retries rejection and keeps owners independent", async () => {
    const first = heldTags();
    const second = heldTags();
    const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(["fresh"]);
    const owner = createTagRequestOwner(read);
    const menu = owner.createMenu(vi.fn());
    const deliver = vi.fn();
    const old = menu.request(deliver);
    const current = menu.request(deliver);
    second.resolve(["new"]);
    await current;
    first.resolve(["old"]);
    await old;
    expect(deliver.mock.calls).toEqual([[["new"]]]);
    await menu.request(deliver);
    await menu.request(deliver);
    expect(deliver.mock.calls).toEqual([[["new"]], [[]], [["fresh"]]]);
    expect(read).toHaveBeenCalledTimes(4);
    const other = createTagRequestOwner(async () => ["other view"]);
    owner.dispose();
    await other.createMenu(vi.fn()).request(deliver);
    expect(deliver).toHaveBeenLastCalledWith(["other view"]);
    other.dispose();
  });

  it.each(["close", "menu dispose", "render", "destroy"])("retires held delivery on %s", async (retirement) => {
    const held = heldTags();
    const read = vi.fn().mockReturnValueOnce(held.promise).mockResolvedValue(["reopened"]);
    const owner = createTagRequestOwner(read);
    const hide = vi.fn();
    const menu = owner.createMenu(hide);
    const deliver = vi.fn();
    const pending = menu.request(deliver);
    if (retirement === "close") menu.close();
    if (retirement === "menu dispose") menu.dispose();
    if (retirement === "render") owner.retireMenus();
    if (retirement === "destroy") owner.dispose();
    held.resolve(["obsolete"]);
    await pending;
    expect(deliver).not.toHaveBeenCalled();
    expect(hide).toHaveBeenCalledTimes(2);
    await menu.request(deliver);
    expect(read).toHaveBeenCalledTimes(retirement === "close" ? 2 : 1);
    if (retirement === "close") expect(deliver).toHaveBeenCalledWith(["reopened"]);
    if (retirement === "render") {
      await owner.createMenu(vi.fn()).request(deliver);
      expect(deliver).toHaveBeenCalledWith(["reopened"]);
    }
    if (retirement === "destroy") {
      await owner.createMenu(vi.fn()).request(deliver);
      expect(read).toHaveBeenCalledTimes(1);
    }
    owner.dispose();
  });
});

function tagMenu(view) {
  const row = view.dom.querySelector('.properties-row[data-key="tags"]');
  return {
    input: row.querySelector(".properties-chip-input"),
    menu: row.querySelector(".properties-chip-adder .properties-menu"),
  };
}

function menuItems(menu) {
  return [...menu.querySelectorAll(".properties-menu-item")].map((item) => item.textContent);
}

function tagsResponse(tags) {
  return { ok: true, json: async () => tags };
}

describe("real Properties tag request lifetimes", () => {
  it("recovers after a bound vault read fails and refreshes the same menu after the vault changes", async () => {
    const freshTags = Array.from({ length: 10 }, (_, i) => `fresh${i}`);
    let vaultTags = ["ALPHA", "first"];
    const current = () => true;
    const read = vi.fn(() => Promise.resolve(vaultTags)).mockRejectedValueOnce(new Error("offline"));
    const readers = createEditorPluginReaders({ current, vault: { current, read } });
    const fixture = await makeEditor("---\ntags: [alpha]\n---\n\nbody\n", readers);
    const { input, menu } = tagMenu(fixture.view);
    input.focus();
    await flushPromises();
    expect(menu.hidden).toBe(true);
    expect(read.mock.calls).toEqual([["tags"]]);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();
    expect(menuItems(menu)).toEqual(["first"]);
    input.blur();
    expect(menu.hidden).toBe(true);
    vaultTags = ["alpha", ...freshTags];
    input.focus();
    await flushPromises();
    expect(menuItems(menu)).toEqual(freshTags.slice(0, 8));
    expect(menu.hidden).toBe(false);
    expect(read.mock.calls).toEqual([["tags"], ["tags"], ["tags"]]);
    menu.firstChild.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    expect(fixture.getMarkdown()).toContain("- fresh0");
    expect(tagMenu(fixture.view).input).toBe(input);
    expect(menu.hidden).toBe(true);
  });

  it("keeps a newer input reply when the older focus reply arrives last", async () => {
    const first = heldTags();
    const second = heldTags();
    const readTags = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { view } = await makeEditor("---\ntags: []\n---\n\nbody\n", { readTags });
    const { input, menu } = tagMenu(view);
    input.focus();
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(readTags).toHaveBeenCalledTimes(2);
    second.resolve(["newer"]);
    await flushPromises();
    expect(menuItems(menu)).toEqual(["newer"]);
    first.resolve(["older"]);
    await flushPromises();
    expect(menuItems(menu)).toEqual(["newer"]);
  });

  it.each(["blur", "escape", "add chip", "remove original chip", "remove added chip", "full render", "external render", "destroy"])(
    "cannot reopen an obsolete menu after %s", async (retirement) => {
      const held = heldTags();
      const readTags = vi.fn().mockReturnValueOnce(held.promise).mockResolvedValue(["current"]);
      const fixture = await makeEditor("---\ntags: [alpha]\n---\n\nbody\n", { readTags });
      const { input, menu } = tagMenu(fixture.view);
      if (retirement === "remove added chip") {
        input.value = "added";
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }
      input.focus();
      expect(readTags).toHaveBeenCalledTimes(1);
      expect(menu.hidden).toBe(true);
      if (retirement === "blur") input.blur();
      if (retirement === "escape") input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      if (retirement === "add chip") {
        input.value = "added";
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }
      if (retirement === "remove original chip" || retirement === "remove added chip") {
        fixture.view.dom.querySelector(`[aria-label="remove ${retirement === "remove original chip" ? "alpha" : "added"}"]`).click();
      }
      if (retirement === "full render") {
        const custom = fixture.view.dom.querySelector('[aria-label="custom property name"]');
        custom.value = "extra";
        custom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      }
      if (retirement === "external render") fixture.editor.action(replaceAll("---\ntags: [replacement]\n---\n\nbody\n"));
      if (retirement === "destroy") await destroyEditor(fixture.editor);
      held.resolve(["obsolete"]);
      await flushPromises();
      expect(menu.hidden).toBe(true);
      expect(menuItems(menu)).toEqual([]);
      if (retirement !== "destroy") {
        const live = tagMenu(fixture.view);
        live.input.dispatchEvent(new Event("input", { bubbles: true }));
        await flushPromises();
        expect(menuItems(live.menu)).toEqual(["current"]);
        expect(live.menu.hidden).toBe(false);
      }
    },
  );
});
