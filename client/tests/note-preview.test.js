import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api.js", () => ({ getPlugins: vi.fn(), renderBuffer: vi.fn() }));
vi.mock("../pluginSettings.js", () => ({ disabledPluginIds: vi.fn() }));
const transport = vi.hoisted(() => vi.fn());
vi.mock("axios", async importOriginal => {
  const { default: axios } = await importOriginal();
  return { default: { create: options => axios.create({ ...options, adapter: transport }) } };
});

import { getPlugins, renderBuffer } from "../api.js";
import { disabledPluginIds } from "../pluginSettings.js";
import { createNotePreview } from "../notePreview.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

describe("unsaved note preview", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    getPlugins.mockResolvedValue([{ id: "off" }]);
    disabledPluginIds.mockReturnValue(["off"]);
    renderBuffer.mockResolvedValue("<p>rendered</p>");
  });
  afterEach(() => vi.useRealTimers());

  it("debounces repeated schedules by 400ms and publishes a read-only snapshot", async () => {
    const render = vi.fn(async getBuffer => `<p>${getBuffer()}</p>`);
    const changed = vi.fn();
    const preview = createNotePreview({ render, changed });
    const intent = { isActive: () => true, getBuffer: () => "unsaved" };
    expect(preview.state()).toEqual({ html: "" });
    preview.schedule(intent);
    await vi.advanceTimersByTimeAsync(300);
    preview.schedule(intent);
    await vi.advanceTimersByTimeAsync(399);
    expect(render).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(render).toHaveBeenCalledOnce();
    expect(preview.state()).toEqual({ html: "<p>unsaved</p>" });
    expect(changed).toHaveBeenCalledExactlyOnceWith(preview.state());
    expect(Object.isFrozen(preview.state())).toBe(true);
  });

  it("accepts an injected render and delay without transport calls", async () => {
    const preview = createNotePreview({ render: async () => "custom", delay: 12 });
    preview.schedule({ isActive: () => true, getBuffer: () => "buffer" });
    await vi.advanceTimersByTimeAsync(11);
    expect(preview.state().html).toBe("");
    await vi.advanceTimersByTimeAsync(1);
    expect(preview.state().html).toBe("custom");
    expect(getPlugins).not.toHaveBeenCalled();
    expect(renderBuffer).not.toHaveBeenCalled();
  });

  it("does not schedule outside preview or render after leaving before the debounce", async () => {
    let active = false;
    const render = vi.fn();
    const preview = createNotePreview({ render });
    const intent = { isActive: () => active, getBuffer: () => "buffer" };
    preview.schedule(intent);
    expect(vi.getTimerCount()).toBe(0);
    active = true;
    preview.schedule(intent);
    active = false;
    await vi.advanceTimersByTimeAsync(400);
    expect(render).not.toHaveBeenCalled();
    expect(preview.state().html).toBe("");
  });

  it("uses the retained unsaved buffer after plugin discovery and current disabled ids", async () => {
    const pending = deferred();
    getPlugins.mockReturnValue(pending.promise);
    let buffer = "switch-time buffer";
    const changed = vi.fn();
    const preview = createNotePreview({ changed });
    preview.schedule({ isActive: () => true, getBuffer: () => buffer });
    await vi.advanceTimersByTimeAsync(400);
    expect(renderBuffer).not.toHaveBeenCalled();
    buffer = "latest retained buffer";
    pending.resolve([{ id: "off" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(disabledPluginIds).toHaveBeenCalledWith([{ id: "off" }]);
    expect(renderBuffer).toHaveBeenCalledExactlyOnceWith("latest retained buffer", ["off"]);
    expect(changed).toHaveBeenCalledExactlyOnceWith({ html: "<p>rendered</p>" });
  });

  it("reads the current note path when the retained buffer is sent", async () => {
    const pending = deferred();
    getPlugins.mockReturnValue(pending.promise);
    let path = "old/note";
    const preview = createNotePreview({ getPath: () => path });
    preview.schedule({ isActive: () => true, getBuffer: () => "![photo](photo.png)" });
    await vi.advanceTimersByTimeAsync(400);
    path = "folder/note";
    pending.resolve([{ id: "off" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(renderBuffer).toHaveBeenCalledExactlyOnceWith("![photo](photo.png)", ["off"], "folder/note");
  });

  it("sends a non-empty note path in the buffer render query and omits an empty one", async () => {
    const { renderBuffer: postBuffer } = await vi.importActual("../api.js");
    transport.mockResolvedValue({ status: 200, data: "<p>rendered</p>" });
    await postBuffer("buffer", ["off"], "folder/note");
    await postBuffer("untitled", []);
    expect(transport.mock.calls.map(([config]) => [config.method, config.url, config.params])).toEqual([
      ["post", "render", { disabled: "off", path: "folder/note" }],
      ["post", "render", {}],
    ]);
  });

  it.each(["plugins", "render"])("keeps the existing preview error HTML on %s failure", async phase => {
    if (phase === "plugins") getPlugins.mockRejectedValue(Error("discovery failed"));
    else renderBuffer.mockRejectedValue(Error("render failed"));
    const changed = vi.fn();
    const preview = createNotePreview({ changed });
    preview.schedule({ isActive: () => true, getBuffer: () => "unsaved" });
    await vi.advanceTimersByTimeAsync(400);
    expect(preview.state().html).toBe('<p class="render-error">Preview render failed.</p>');
    expect(changed).toHaveBeenCalledExactlyOnceWith(preview.state());
  });

  it("dispose clears the pending timer and refuses future schedules", async () => {
    const render = vi.fn();
    const changed = vi.fn();
    const preview = createNotePreview({ render, changed });
    const intent = { isActive: () => true, getBuffer: () => "retired" };
    preview.schedule(intent);
    expect(vi.getTimerCount()).toBe(1);
    preview.dispose();
    expect(vi.getTimerCount()).toBe(0);
    preview.dispose();
    preview.schedule(intent);
    await vi.advanceTimersByTimeAsync(400);
    expect(render).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(preview.state().html).toBe("");
  });

  it("dispose during plugin discovery prevents a later buffer request", async () => {
    const pending = deferred();
    getPlugins.mockReturnValue(pending.promise);
    const changed = vi.fn();
    const preview = createNotePreview({ changed });
    preview.schedule({ isActive: () => true, getBuffer: () => "retired" });
    await vi.advanceTimersByTimeAsync(400);
    expect(getPlugins).toHaveBeenCalledOnce();
    preview.dispose();
    pending.resolve([{ id: "off" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(disabledPluginIds).not.toHaveBeenCalled();
    expect(renderBuffer).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(preview.state().html).toBe("");
  });

  it.each(["success", "failure"])("dispose fences an already-started render's late %s", async outcome => {
    const pending = deferred();
    renderBuffer.mockReturnValue(pending.promise);
    const changed = vi.fn();
    const preview = createNotePreview({ changed });
    preview.schedule({ isActive: () => true, getBuffer: () => "retired" });
    await vi.advanceTimersByTimeAsync(400);
    expect(renderBuffer).toHaveBeenCalledExactlyOnceWith("retired", ["off"]);
    preview.dispose();
    if (outcome === "success") pending.resolve("<p>retired result</p>");
    else pending.reject(Error("retired failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).not.toHaveBeenCalled();
    expect(preview.state().html).toBe("");
  });
  it("cancel clears a pending timer while allowing a fresh edit session to schedule", async () => {
    const render = vi.fn(async getBuffer => getBuffer()), changed = vi.fn();
    const preview = createNotePreview({ render, changed });
    preview.schedule({ isActive: () => true, getBuffer: () => "retired" });
    preview.cancel(); expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(400); expect(render).not.toHaveBeenCalled();
    preview.schedule({ isActive: () => true, getBuffer: () => "current" });
    await vi.advanceTimersByTimeAsync(400);
    expect(changed).toHaveBeenCalledExactlyOnceWith({ html: "current" });
  });
  it.each(["success", "failure"])("cancel fences retired render %s across re-entry", async outcome => {
    const old = deferred(), changed = vi.fn();
    const render = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce("current");
    const preview = createNotePreview({ render, changed });
    const intent = { isActive: () => true, getBuffer: () => "buffer" };
    preview.schedule(intent); await vi.advanceTimersByTimeAsync(400); preview.cancel();
    preview.schedule(intent); await vi.advanceTimersByTimeAsync(400);
    if (outcome === "success") old.resolve("retired"); else old.reject(Error("retired failure"));
    await vi.advanceTimersByTimeAsync(0);
    expect(changed).toHaveBeenCalledExactlyOnceWith({ html: "current" }); expect(preview.state().html).toBe("current");
  });
  it("cancel during plugin discovery prevents retired transport after re-entry", async () => {
    const old = deferred(), changed = vi.fn(); getPlugins.mockReturnValueOnce(old.promise);
    const preview = createNotePreview({ changed });
    const intent = { isActive: () => true, getBuffer: () => "buffer" };
    preview.schedule(intent); await vi.advanceTimersByTimeAsync(400); preview.cancel();
    old.resolve([]); await vi.advanceTimersByTimeAsync(0);
    expect(renderBuffer).not.toHaveBeenCalled(); expect(changed).not.toHaveBeenCalled();
  });
});
