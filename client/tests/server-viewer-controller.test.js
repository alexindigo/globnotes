import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ getPlugins: vi.fn(), getRenderedHtml: vi.fn() }));
vi.mock("../pluginSettings.js", () => ({ disabledPluginIds: vi.fn(), viewLineNumbers: { value: false } }));
vi.mock("../bus/index.js", () => ({
  subscribe: vi.fn(() => vi.fn()),
  TOPICS: { PLUGIN_TOGGLE: "plugin:toggle", PLUGIN_AUTO_ENABLE: "plugin:auto-enable", PLUGIN_RENDER_RETURN: "plugin:render-return", THEME_CHANGE: "theme:change" },
}));

import { getPlugins, getRenderedHtml } from "../api.js";
import { subscribe } from "../bus/index.js";
import { disabledPluginIds, viewLineNumbers } from "../pluginSettings.js";
import { createServerViewer } from "../serverViewer.js";
import { createConnectionLifetime, HIDDEN_GRACE_MS } from "../connectionLifetime.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function surface(overrides = {}) {
  const context = { title: "Current", root: {} };
  const setHtml = vi.fn(), rendered = vi.fn(), failed = vi.fn(), reportError = vi.fn();
  const viewer = createServerViewer({ getContext: () => context, setHtml, rendered, failed, reportError, ...overrides });
  return { context, setHtml, rendered, failed, reportError, ...viewer };
}

describe("saved-note render owner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPlugins.mockReset().mockResolvedValue([{ id: "off" }]);
    disabledPluginIds.mockReset().mockReturnValue(["off"]);
    getRenderedHtml.mockReset().mockResolvedValue("<p>Current</p>");
    viewLineNumbers.value = false;
  });

  it("awaits plugin discovery before reading live preferences and delivering HTML", async () => {
    const plugins = deferred();
    getPlugins.mockReturnValue(plugins.promise);
    const viewer = surface();
    const pending = viewer.renderNote();
    expect(disabledPluginIds).not.toHaveBeenCalled();
    expect(getRenderedHtml).not.toHaveBeenCalled();
    expect(viewer.rendered).not.toHaveBeenCalled();
    viewLineNumbers.value = true;
    disabledPluginIds.mockReturnValue(["off", "newly-disabled"]);
    plugins.resolve([{ id: "off" }, { id: "newly-disabled" }]);
    await pending;
    expect(disabledPluginIds).toHaveBeenCalledExactlyOnceWith([{ id: "off" }, { id: "newly-disabled" }]);
    expect(getRenderedHtml).toHaveBeenCalledExactlyOnceWith("Current", ["off", "newly-disabled"], true);
    expect(viewer.setHtml).toHaveBeenCalledExactlyOnceWith("<p>Current</p>");
    expect(viewer.rendered).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
    expect(viewer.failed).not.toHaveBeenCalled();
  });

  it.each(["title", "root"])("does not request a render without a %s", async key => {
    const viewer = surface();
    viewer.context[key] = null;
    await viewer.renderNote();
    expect(getPlugins).not.toHaveBeenCalled();
    expect(getRenderedHtml).not.toHaveBeenCalled();
    expect(viewer.rendered).not.toHaveBeenCalled();
  });

  it("accepts a render adapter without calling transport", async () => {
    const render = vi.fn().mockResolvedValue("injected");
    const viewer = surface({ render });
    await viewer.renderNote();
    expect(render).toHaveBeenCalledExactlyOnceWith("Current", expect.any(Function));
    expect(viewer.setHtml).toHaveBeenCalledExactlyOnceWith("injected");
    expect(viewer.rendered).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
    expect(getPlugins).not.toHaveBeenCalled();
    expect(getRenderedHtml).not.toHaveBeenCalled();
  });

  it("supersedes a pending plugin lookup even for the same title and surface", async () => {
    const oldPlugins = deferred();
    getPlugins.mockReturnValueOnce(oldPlugins.promise);
    const viewer = surface();
    const old = viewer.renderNote();
    await viewer.renderNote();
    oldPlugins.resolve([{ id: "retired" }]);
    await old;
    expect(getRenderedHtml).toHaveBeenCalledOnce();
    expect(disabledPluginIds).toHaveBeenCalledExactlyOnceWith([{ id: "off" }]);
    expect(viewer.rendered).toHaveBeenCalledOnce();
  });

  it.each(["success", "failure"])("ignores an older response's %s after a newer render", async outcome => {
    const oldRender = deferred();
    getRenderedHtml.mockReturnValueOnce(oldRender.promise);
    const viewer = surface();
    const old = viewer.renderNote();
    await Promise.resolve();
    viewer.context.title = "New";
    getRenderedHtml.mockResolvedValue("<p>New</p>");
    await viewer.renderNote();
    if (outcome === "success") oldRender.resolve("<p>Old</p>");
    else oldRender.reject(Error("retired"));
    await old;
    expect(viewer.setHtml).toHaveBeenCalledExactlyOnceWith("<p>New</p>");
    expect(viewer.rendered).toHaveBeenCalledOnce();
    expect(viewer.failed).not.toHaveBeenCalled();
    expect(viewer.reportError).not.toHaveBeenCalled();
  });

  it.each(["title", "root"])("fences a response when its %s changes without a new request", async key => {
    const render = deferred();
    getRenderedHtml.mockReturnValue(render.promise);
    const viewer = surface();
    const pending = viewer.renderNote();
    await Promise.resolve();
    viewer.context[key] = key === "title" ? "Other" : {};
    render.resolve("retired");
    await pending;
    expect(viewer.setHtml).not.toHaveBeenCalled();
    expect(viewer.rendered).not.toHaveBeenCalled();
    expect(viewer.failed).not.toHaveBeenCalled();
  });

  it("disposal prevents a pending plugin lookup from issuing a render request", async () => {
    const plugins = deferred();
    getPlugins.mockReturnValue(plugins.promise);
    const viewer = surface();
    const pending = viewer.renderNote();
    viewer.dispose();
    plugins.resolve([]);
    await pending;
    expect(disabledPluginIds).not.toHaveBeenCalled();
    expect(getRenderedHtml).not.toHaveBeenCalled();
    expect(viewer.rendered).not.toHaveBeenCalled();
  });

  it.each(["success", "failure"])("disposal fences an in-flight render's %s", async outcome => {
    const render = deferred();
    getRenderedHtml.mockReturnValue(render.promise);
    const viewer = surface();
    const pending = viewer.renderNote();
    await Promise.resolve();
    viewer.dispose();
    if (outcome === "success") render.resolve("retired"); else render.reject(Error("retired"));
    await pending;
    expect(viewer.setHtml).not.toHaveBeenCalled();
    expect(viewer.rendered).not.toHaveBeenCalled();
    expect(viewer.failed).not.toHaveBeenCalled();
    expect(viewer.reportError).not.toHaveBeenCalled();
  });

  it.each(["plugins", "disabled", "render"])("reports active %s failures to the presentation callback", async phase => {
    const error = Error(phase);
    if (phase === "plugins") getPlugins.mockRejectedValue(error);
    if (phase === "disabled") disabledPluginIds.mockImplementation(() => { throw error; });
    if (phase === "render") getRenderedHtml.mockRejectedValue(error);
    const viewer = surface();
    await viewer.renderNote();
    expect(viewer.reportError).toHaveBeenCalledExactlyOnceWith("Note render failed", error);
    expect(viewer.failed).toHaveBeenCalledExactlyOnceWith(error);
    expect(viewer.rendered).not.toHaveBeenCalled();
  });

  it("leaves DOM presentation failures outside the request error path", async () => {
    const viewer = surface();
    const error = Error("DOM postprocessing");
    viewer.rendered.mockImplementation(() => { throw error; });
    await expect(viewer.renderNote()).rejects.toBe(error);
    expect(viewer.failed).not.toHaveBeenCalled();
    expect(viewer.reportError).not.toHaveBeenCalled();
  });

  it("keeps an HTML insertion failure in the original render error path", async () => {
    const viewer = surface();
    const error = Error("HTML insertion");
    viewer.setHtml.mockImplementation(() => { throw error; });
    await viewer.renderNote();
    expect(viewer.failed).toHaveBeenCalledExactlyOnceWith(error);
    expect(viewer.reportError).toHaveBeenCalledExactlyOnceWith("Note render failed", error);
    expect(viewer.rendered).not.toHaveBeenCalled();
  });

  it("provides a lifetime predicate for asynchronous DOM postprocessing", async () => {
    const viewer = surface();
    await viewer.renderNote();
    const isCurrent = viewer.rendered.mock.calls[0][0];
    expect(isCurrent()).toBe(true);
    await viewer.renderNote();
    expect(isCurrent()).toBe(false);
    const latest = viewer.rendered.mock.calls[1][0];
    expect(latest()).toBe(true);
    viewer.dispose();
    expect(latest()).toBe(false);
  });

  it("stays busy from the request until the asynchronous enhancements settle", async () => {
    const enhancements = deferred(), busy = vi.fn(), rendered = vi.fn(() => enhancements.promise);
    const viewer = surface({ busy, rendered });
    const pending = viewer.renderNote();
    expect(busy.mock.calls).toEqual([[true]]);
    await vi.waitFor(() => expect(rendered).toHaveBeenCalledOnce());
    expect(viewer.setHtml).toHaveBeenCalledOnce();
    expect(busy.mock.calls).toEqual([[true]]);
    enhancements.resolve();
    await pending;
    expect(busy.mock.calls).toEqual([[true], [false]]);
  });

  it("ends the busy period on a failed render", async () => {
    const busy = vi.fn();
    getRenderedHtml.mockRejectedValue(Error("render"));
    const viewer = surface({ busy });
    await viewer.renderNote();
    expect(busy.mock.calls).toEqual([[true], [false]]);
  });

  it("leaves the busy period to the newer render when an older one settles", async () => {
    const oldEnhancements = deferred(), newEnhancements = deferred(), busy = vi.fn();
    const rendered = vi.fn().mockReturnValueOnce(oldEnhancements.promise).mockReturnValueOnce(newEnhancements.promise);
    const viewer = surface({ busy, rendered });
    const old = viewer.renderNote();
    await vi.waitFor(() => expect(rendered).toHaveBeenCalledOnce());
    const current = viewer.renderNote();
    await vi.waitFor(() => expect(rendered).toHaveBeenCalledTimes(2));
    oldEnhancements.resolve();
    await old;
    expect(busy.mock.calls).toEqual([[true], [true]]);
    newEnhancements.resolve();
    await current;
    expect(busy.mock.calls).toEqual([[true], [true], [false]]);
  });

  it.each(["title", "root"])("ends the busy period when a request without a %s supersedes a pending render", async key => {
    const pending = deferred(), busy = vi.fn();
    getRenderedHtml.mockReturnValueOnce(pending.promise);
    const viewer = surface({ busy });
    const old = viewer.renderNote();
    expect(busy.mock.calls).toEqual([[true]]);
    viewer.context[key] = key === "title" ? "" : null;
    await viewer.renderNote();
    expect(busy.mock.calls.at(-1)).toEqual([false]);
    pending.resolve("<p>Old</p>");
    await old;
    expect(busy.mock.calls.at(-1)).toEqual([false]);
    expect(viewer.setHtml).not.toHaveBeenCalled();
  });

  it("ends the busy period when the surface changes under a pending response without a new request", async () => {
    const pending = deferred(), busy = vi.fn();
    getRenderedHtml.mockReturnValueOnce(pending.promise);
    const viewer = surface({ busy });
    const old = viewer.renderNote();
    viewer.context.title = "Elsewhere";
    pending.resolve("<p>Old</p>");
    await old;
    expect(viewer.setHtml).not.toHaveBeenCalled();
    expect(busy.mock.calls).toEqual([[true], [false]]);
  });

  it("ends the busy period on dispose, and a late response cannot reopen it", async () => {
    const pending = deferred(), busy = vi.fn();
    getRenderedHtml.mockReturnValueOnce(pending.promise);
    const viewer = surface({ busy });
    const old = viewer.renderNote();
    viewer.dispose();
    expect(busy.mock.calls).toEqual([[true], [false]]);
    pending.resolve("<p>Old</p>");
    await old;
    expect(busy.mock.calls).toEqual([[true], [false]]);
  });

  it("rerenders for each plugin/theme fact and releases the subscriptions on dispose", async () => {
    const viewer = surface();
    expect(subscribe.mock.calls.map(([topic]) => topic)).toEqual([
      "plugin:toggle", "plugin:auto-enable", "plugin:render-return", "theme:change",
    ]);
    for (const [, handler] of subscribe.mock.calls) await handler();
    expect(viewer.rendered).toHaveBeenCalledTimes(4);
    viewer.dispose();
    for (const { value: unsubscribe } of subscribe.mock.results) expect(unsubscribe).toHaveBeenCalledOnce();
  });
});

describe("a render whose reply was lost", () => {
  const lost = { code: "ERR_NETWORK" }, refused = { response: { status: 404 } };
  const viewers = [];
  /** A surface that records every call in order, with its tries in `render`. */
  function recorded(render, overrides = {}) {
    const calls = [], context = { title: "Current", root: {} };
    const note = name => (...args) => { calls.push([name, ...args]); };
    const viewer = createServerViewer({ getContext: () => context, render, setHtml: note("html"), rendered: () => { calls.push(["rendered"]); },
      failed: note("failed"), retrying: note("retrying"), busy: note("busy"), reportError: note("report"), ...overrides });
    viewers.push(viewer);
    return { ...viewer, calls, context };
  }
  beforeEach(() => {
    vi.useFakeTimers(); vi.clearAllMocks();
    getPlugins.mockReset().mockResolvedValue([]);
    disabledPluginIds.mockReset().mockReturnValue([]);
    getRenderedHtml.mockReset().mockResolvedValue("<p>Current</p>");
  });
  afterEach(() => { viewers.splice(0).forEach(viewer => viewer.dispose()); vi.useRealTimers(); });

  it("shows the note after the next try, with one message and one report for the series", async () => {
    const render = vi.fn().mockRejectedValueOnce(lost).mockRejectedValueOnce({ response: { status: 503 } }).mockResolvedValue("<p>Note</p>");
    const viewer = recorded(render);
    await viewer.renderNote();
    const first = [["busy", true], ["report", "Note render failed", lost], ["retrying"], ["busy", false]];
    expect(viewer.calls).toEqual(first);
    await vi.advanceTimersByTimeAsync(500);
    // The second try says nothing to the surface, so the message can't flash.
    expect(viewer.calls).toEqual([...first, ["busy", true], ["busy", false]]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(viewer.calls).toEqual([...first, ["busy", true], ["busy", false], ["busy", true], ["html", "<p>Note</p>"], ["rendered"], ["busy", false]]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(render).toHaveBeenCalledTimes(3);
  });

  it("reads the plugin list again when that was the lost reply", async () => {
    getPlugins.mockRejectedValueOnce(lost).mockResolvedValue([{ id: "off" }]);
    disabledPluginIds.mockReturnValue(["off"]);
    const viewer = recorded(undefined);
    await viewer.renderNote();
    expect(getRenderedHtml).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(getPlugins).toHaveBeenCalledTimes(2);
    expect(getRenderedHtml).toHaveBeenCalledExactlyOnceWith("Current", ["off"], false);
    expect(viewer.calls.filter(([name]) => name === "html")).toEqual([["html", "<p>Current</p>"]]);
  });

  it("is final for a refusal, for our own error and for HTML that can't be inserted", async () => {
    const own = TypeError("ours"), insertion = Error("insertion");
    for (const [render, error, overrides] of [
      [vi.fn().mockRejectedValue(refused), refused],
      [vi.fn().mockRejectedValue(own), own],
      [vi.fn().mockResolvedValue("x"), insertion, { setHtml() { throw insertion; } }],
    ]) {
      const viewer = recorded(render, overrides);
      await viewer.renderNote();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(render).toHaveBeenCalledOnce();
      expect(viewer.calls).toEqual([["busy", true], ["report", "Note render failed", error], ["failed", error], ["busy", false]]);
    }
  });

  it("turns final when a later try is refused, without a second report", async () => {
    const render = vi.fn().mockRejectedValueOnce(lost).mockRejectedValue(refused);
    const viewer = recorded(render);
    await viewer.renderNote();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(render).toHaveBeenCalledTimes(2);
    expect(viewer.calls.filter(([name]) => name !== "busy")).toEqual([["report", "Note render failed", lost], ["retrying"], ["failed", refused]]);
  });

  it("another title ends the series and starts the delays over", async () => {
    const render = vi.fn().mockRejectedValue(lost);
    const viewer = recorded(render);
    await viewer.renderNote();
    await vi.advanceTimersByTimeAsync(500 + 1000);
    viewer.context.title = "Other";
    await viewer.renderNote();
    render.mockClear();
    await vi.advanceTimersByTimeAsync(499); expect(render).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(render.mock.calls.map(([title]) => title)).toEqual(["Other"]);
  });

  it.each(["title", "root"])("a try that is due for another %s asks nothing", async key => {
    const render = vi.fn().mockRejectedValue(lost);
    const viewer = recorded(render);
    await viewer.renderNote();
    viewer.context[key] = key === "title" ? "Other" : {};
    await vi.advanceTimersByTimeAsync(60_000);
    expect(render).toHaveBeenCalledOnce();
  });

  it.each(["success", "failure"])("a newer render replaces a held try, whose late %s changes nothing", async outcome => {
    const held = deferred(), render = vi.fn().mockRejectedValueOnce(lost).mockReturnValueOnce(held.promise).mockResolvedValue("<p>New</p>");
    const viewer = recorded(render);
    await viewer.renderNote();
    await vi.advanceTimersByTimeAsync(500);
    expect(render).toHaveBeenCalledTimes(2);
    const [, themeChanged] = subscribe.mock.calls.at(-1);
    await themeChanged();
    const settled = viewer.calls.slice();
    expect(settled.slice(-4)).toEqual([["busy", true], ["html", "<p>New</p>"], ["rendered"], ["busy", false]]);
    if (outcome === "success") held.resolve("<p>Old</p>"); else held.reject(lost);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(viewer.calls).toEqual(settled);
    expect(render).toHaveBeenCalledTimes(3);
  });

  it.each(["waiting", "held"])("dispose ends a %s series", async state => {
    const held = deferred(), render = vi.fn().mockRejectedValueOnce(lost).mockReturnValueOnce(held.promise);
    const viewer = recorded(render);
    await viewer.renderNote();
    if (state === "held") await vi.advanceTimersByTimeAsync(500);
    viewer.dispose();
    const ended = viewer.calls.slice(), asked = render.mock.calls.length;
    held.resolve("<p>Old</p>");
    await vi.advanceTimersByTimeAsync(60_000);
    expect([viewer.calls, render.mock.calls.length, vi.getTimerCount()]).toEqual([ended, asked, 0]);
  });

  it("a hidden page sends no tries; shown again, it goes on", async () => {
    const lifetime = createConnectionLifetime(), render = vi.fn().mockRejectedValueOnce(lost).mockResolvedValue("<p>Note</p>");
    const viewer = recorded(render, { lifetime });
    lifetime.setVisible(false); await vi.advanceTimersByTimeAsync(HIDDEN_GRACE_MS);
    await viewer.renderNote();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(render).toHaveBeenCalledOnce();
    lifetime.setVisible(true); await vi.advanceTimersByTimeAsync(500);
    expect(viewer.calls.filter(([name]) => name === "html")).toEqual([["html", "<p>Note</p>"]]);
  });

  it("reports an enhancement that fails after a later try, without another try", async () => {
    const error = Error("enhancement"), render = vi.fn().mockRejectedValueOnce(lost).mockResolvedValue("<p>Note</p>");
    const viewer = recorded(render, { rendered() { throw error; } });
    await viewer.renderNote();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(render).toHaveBeenCalledTimes(2);
    expect(viewer.calls.at(-1)).toEqual(["report", "Note render failed", error]);
  });
});
