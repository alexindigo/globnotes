// SPDX-License-Identifier: LGPL-3.0-only
import { describe, expect, it, vi } from "vitest";
import { TOPICS } from "../bus/topics.js";
import { createPluginRuntime, returnedRenderPlugins } from "../pluginRuntime.js";

const plugin = (id, renderReturn, enabled = true) => ({ id, enabled, ...(renderReturn ? { renderReturn } : {}) });

describe("returnedRenderPlugins", () => {
  it("names enabled plugins whose comeback token is new, once", () => {
    const first = returnedRenderPlugins(new Map(), [plugin("a", "1"), plugin("b"), plugin("c", "1", false)]);
    expect(first).toEqual({ seen: new Map([["a", "1"]]), ids: ["a"] });
    expect(returnedRenderPlugins(first.seen, [plugin("a", "1"), plugin("b")]).ids).toEqual([]);
    expect(returnedRenderPlugins(first.seen, [plugin("a", "2"), plugin("b", "1")]).ids).toEqual(["a", "b"]);
  });
  it("does not take turning a plugin off and on for a comeback", () => {
    const { seen } = returnedRenderPlugins(new Map(), [plugin("a", "1")]);
    const off = returnedRenderPlugins(seen, [plugin("a", "1", false)]), gone = returnedRenderPlugins(off.seen, []);
    expect([off.ids, gone.ids, returnedRenderPlugins(gone.seen, [plugin("a", "1")]).ids]).toEqual([[], [], []]);
    expect(returnedRenderPlugins(gone.seen, [plugin("a", "2")]).ids).toEqual(["a"]);
  });
});

describe("plugin runtime: render plugins that come back", () => {
  function runtime(plugins) {
    let listener, onEvent;
    const publish = vi.fn(), read = vi.fn(async () => ({ contractVersion: 1, policy: { revision: 1 }, plugins: plugins() }));
    const owner = createPluginRuntime({ readCatalog: read, publish, getSession: () => "one",
      openEvents: async options => { onEvent = options.onEvent; return () => {}; }, mountStyles: () => () => {},
      lifetime: { state: () => ({ active: true }), subscribe: next => { listener = next; }, suspendDocument() {}, resumeDocument() {} } });
    return { owner, publish, read, invalidate: () => onEvent({ event: "invalidate" }), document: active => listener(active) };
  }
  const settled = async (read, count) => { await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(count)); for (let i = 0; i < 12; i++) await Promise.resolve(); };

  it("publishes one fact on the server's catalogue event, not for the first catalogue or an unchanged one", async () => {
    let current = [plugin("a", "0"), plugin("b")];
    const { owner, publish, read, invalidate } = runtime(() => current);
    await owner.start("session");
    expect(publish).not.toHaveBeenCalled();
    current = [plugin("a", "0"), plugin("b", "1")];
    invalidate(); await settled(read, 2);
    expect(publish.mock.calls).toEqual([[TOPICS.PLUGIN_RENDER_RETURN, { ids: ["b"] }]]);
    invalidate(); await settled(read, 3);
    expect(publish).toHaveBeenCalledTimes(1);
    owner.stop();
  });

  it("reports a comeback that happened while the document was suspended", async () => {
    let current = [plugin("a")];
    const { owner, publish, read, document } = runtime(() => current);
    await owner.start("session");
    document(false);
    current = [plugin("a", "1")];
    document(true); await settled(read, 2);
    expect(publish.mock.calls).toEqual([[TOPICS.PLUGIN_RENDER_RETURN, { ids: ["a"] }]]);
    owner.stop();
  });
});
