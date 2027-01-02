// SPDX-License-Identifier: LGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPluginRuntime } from "../pluginRuntime.js";
import { createPluginStyles, pluginStylesKey } from "../pluginStyles.js";
import { vaultUrls } from "../../shared/vault_urls.ts";

const plugin = (id, sourceGeneration, enabled = true) => ({ id, enabled, ...(sourceGeneration && { sourceGeneration }) });
const links = () => [...document.querySelectorAll('link[rel="stylesheet"]')];
const hrefs = () => links().map(link => link.getAttribute("href"));
const loaded = link => link.dispatchEvent(new Event("load"));
const failed = link => link.dispatchEvent(new Event("error"));
const version = link => new URL(link.href).searchParams.get("v");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => { for (const link of links()) link.remove(); });

describe("pluginStylesKey", () => {
  it("names the enabled plugins and their code, in order, and nothing else", () => {
    const key = pluginStylesKey([plugin("a", "1"), plugin("b"), plugin("c", "1", false)]);
    expect(key).toBe(pluginStylesKey([{ ...plugin("a", "1"), status: "ready", version: "2" }, plugin("b")]));
    const others = [[plugin("b"), plugin("a", "1")], [plugin("a", "2"), plugin("b")], [plugin("a", "1")], [plugin("a", "1"), plugin("b"), plugin("c", "1")]];
    expect(new Set([key, ...others.map(pluginStylesKey)]).size).toBe(5);
  });
});

describe("plugin styles owner", () => {
  const url = name => next => vaultUrls("", { mode: "named", revision: 1 }, name).app("plugins.css", next && new URLSearchParams({ v: next }));
  let styles;
  beforeEach(() => { styles = createPluginStyles(); styles.open("one", url("alpha")); });
  afterEach(() => styles.close());

  it("loads at once, and the first catalog only names what that link holds", () => {
    expect(hrefs()).toEqual(["/_/plugins.css?vault=alpha"]);
    const [first] = links();
    styles.update([plugin("a", "1")]);
    loaded(first);
    styles.update([plugin("a", "1")]);
    expect(links()).toEqual([first]);
  });

  it("keeps the old styles until the changed ones are loaded, in the same place", () => {
    const [first] = links();
    loaded(first); styles.update([plugin("a", "1")]);
    const later = document.createElement("style"); document.head.append(later);
    styles.update([plugin("a", "2")]);
    const [, second] = links();
    expect(links()).toEqual([first, second]);
    expect(version(second)).toMatch(uuid);
    expect(new URL(second.href).searchParams.get("vault")).toBe("alpha");
    loaded(second);
    expect(links()).toEqual([second]);
    expect(second.nextSibling).toBe(later);
    later.remove();
    styles.update([plugin("a", "2")]);
    expect(links()).toEqual([second]);
  });

  it("keeps the old styles when the changed ones fail, and the next catalog tries again", () => {
    const [first] = links();
    loaded(first); styles.update([plugin("a", "1")]); styles.update([]);
    const attempt = links()[1];
    failed(attempt);
    expect(links()).toEqual([first]);
    styles.update([]);
    const again = links()[1];
    expect(version(again)).not.toBe(version(attempt));
    loaded(again);
    expect(links()).toEqual([again]);
  });

  it.each(["before", "after"])("loads again when the first link failed %s the first catalog", when => {
    const [first] = links();
    if (when === "before") failed(first);
    styles.update([plugin("a", "1")]);
    if (when === "after") { failed(first); expect(links()).toEqual([]); styles.update([plugin("a", "1")]); }
    const [second] = links();
    expect([links().length, second === first]).toEqual([1, false]);
    loaded(second);
    expect(links()).toEqual([second]);
  });

  it("takes styles whose own file arrived, although something they import did not", () => {
    const [first] = links();
    loaded(first); styles.update([]); styles.update([plugin("a", "1")]);
    const second = links()[1];
    Object.defineProperty(second, "sheet", { value: { cssRules: [{}] } });
    failed(second);
    expect(links()).toEqual([second]);
  });

  it("lets only the newest change replace the styles shown", () => {
    const [first] = links();
    loaded(first); styles.update([plugin("a", "1")]);
    styles.update([plugin("a", "2")]);
    const second = links()[1];
    styles.update([plugin("a", "3")]);
    const third = links()[1];
    expect([links().length, third === second]).toEqual([2, false]);
    loaded(second);
    expect(links()).toEqual([first, third]);
    loaded(third);
    expect(links()).toEqual([third]);
  });

  it("drops a change that was taken back while it was loading", () => {
    const [first] = links();
    loaded(first); styles.update([plugin("a", "1")]);
    styles.update([]);
    const second = links()[1];
    styles.update([plugin("a", "1")]);
    expect(links()).toEqual([first]);
    loaded(second);
    expect(links()).toEqual([first]);
  });

  it("stays when the same owner opens it again, and then trusts no link that no catalog has named", () => {
    const [first] = links();
    loaded(first);
    styles.open("one", url("alpha"));
    expect(links()).toEqual([first]);
    styles.update([plugin("a", "1")]);
    expect(links()).toHaveLength(2);
    loaded(links()[1]);
    const [named] = links();
    styles.open("one", url("alpha")); styles.update([plugin("a", "1")]);
    expect(links()).toEqual([named]);
  });

  it("another owner removes what is shown and what is loading", () => {
    const [first] = links();
    loaded(first); styles.update([]); styles.update([plugin("a", "1")]);
    const second = links()[1];
    styles.open("two", url("beta"));
    expect(hrefs()).toEqual(["/_/plugins.css?vault=beta"]);
    loaded(second);
    expect(hrefs()).toEqual(["/_/plugins.css?vault=beta"]);
    styles.close();
    expect(links()).toEqual([]);
    styles.update([plugin("a", "1")]);
    expect(links()).toEqual([]);
  });
});

describe("plugin runtime: styles of the open vault", () => {
  function fixture() {
    const page = { plugins: [plugin("a", "1")], vault: "alpha", session: "one" };
    let listener, onEvent;
    const importModule = vi.fn(async () => ({ activate() {} })), read = vi.fn(async () => ({ contractVersion: 1, plugins: page.plugins }));
    const owner = createPluginRuntime({ readCatalog: read, importModule, getSession: () => page.session, createSdk: () => ({}), removeOwner() {},
      captureVault: () => {
        const urls = vaultUrls("", { mode: "named", revision: 1 }, page.vault);
        return { stylesUrl: next => urls.app("plugins.css", next && new URLSearchParams({ v: next })), pluginUrl: id => `/${id}.js` };
      },
      openEvents: async options => { onEvent = options.onEvent; return () => {}; },
      lifetime: { state: () => ({ active: true }), subscribe: next => { listener = next; }, suspendDocument() {}, resumeDocument() {} } });
    async function settled(act) {
      const count = read.mock.calls.length + 1;
      act();
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(count));
      for (let i = 0; i < 12; i++) await Promise.resolve();
    }
    return { page, owner, importModule, hide: () => listener(false), show: () => settled(() => listener(true)), invalidate: () => settled(() => onEvent({ event: "invalidate" })) };
  }
  let f;
  beforeEach(async () => { f = fixture(); await f.owner.start("one"); loaded(links()[0]); });
  afterEach(() => f.owner.stop());

  it("a turned off plugin changes them without a reload; an unrelated event loads nothing", async () => {
    const [first] = links();
    await f.invalidate();
    expect(links()).toEqual([first]);
    f.page.plugins = [plugin("a", "1", false)];
    await f.invalidate();
    expect(links()).toHaveLength(2);
    loaded(links()[1]);
    expect(links()).not.toContain(first);
  });

  it("asks for them before new plugin code starts, which does not wait", async () => {
    let present;
    f.importModule.mockImplementationOnce(async () => { present = links().length; return { activate() {} }; });
    f.page.plugins = [{ ...plugin("a", "2"), runtime: { client: true } }];
    await f.invalidate();
    expect([present, links().length]).toEqual([2, 2]);
    expect(f.owner.browserGenerations.value.get("a").status).toBe("ready");
  });

  it("a hidden page keeps them, and compares them with its next catalog", async () => {
    const [first] = links();
    f.hide();
    expect(links()).toEqual([first]);
    await f.show();
    expect(links()).toEqual([first]);
    f.hide();
    f.page.plugins = [];
    await f.show();
    expect(links()).toHaveLength(2);
    expect(links()[0]).toBe(first);
  });

  it.each(["vault", "session"])("another %s removes them", async what => {
    const [first] = links();
    f.page.plugins = [];
    if (what === "vault") f.page.vault = "beta";
    f.page.session = "two";
    await f.owner.start("two");
    expect(links()).not.toContain(first);
    expect(hrefs()).toEqual([`/_/plugins.css?vault=${f.page.vault}`]);
  });

  it("another session removes them while the page is hidden, and so does stopping", async () => {
    f.hide();
    f.page.session = "two";
    await f.owner.start("two");
    expect(links()).toEqual([]);
    await f.show();
    expect(links()).toHaveLength(1);
    f.hide();
    f.owner.stop();
    expect(links()).toEqual([]);
  });
});
