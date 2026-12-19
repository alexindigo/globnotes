// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../router.js", () => ({ default: { push: vi.fn() } }));

import { classifyAnchorClick, handleAnchorClick } from "../anchorClicks.js";
import { renderWithPlugins } from "../noteRendering.js";
import router from "../router.js";

const NOTE = "http://localhost:8080/anchors";

describe("classifyAnchorClick", () => {
  it("bare in-page anchor → same-page-anchor", () => {
    expect(classifyAnchorClick("#section-one", NOTE)).toBe("same-page-anchor");
  });

  it("empty fragment → same-page-anchor (harmless no-op)", () => {
    expect(classifyAnchorClick("#", NOTE)).toBe("same-page-anchor");
  });

  it("app fragments stay router entries (#view:L5, #source)", () => {
    expect(classifyAnchorClick("#view:L5", NOTE)).toBe("app-fragment");
    expect(classifyAnchorClick("#source", NOTE)).toBe("app-fragment");
    expect(classifyAnchorClick("#edit", NOTE)).toBe("app-fragment");
  });

  it("different note path → cross-page", () => {
    expect(classifyAnchorClick("/other-note", NOTE)).toBe("cross-page");
    expect(classifyAnchorClick("other-note", NOTE)).toBe("cross-page");
  });

  it("same path with different query → cross-page", () => {
    expect(classifyAnchorClick("/anchors?x=1#section-one", NOTE)).toBe(
      "cross-page",
    );
  });

  it("external URL → cross-page", () => {
    expect(classifyAnchorClick("https://example.com", NOTE)).toBe(
      "cross-page",
    );
  });

  it.each([
    "https://localhost:8080/anchors#source",
    "http://localhost:8081/anchors#section-one",
    "http://other.home:8080/anchors#edit",
  ])("leaves a matching path on another origin to the browser: %s", href => {
    expect(classifyAnchorClick(href, NOTE)).toBe("cross-page");
  });

  it("path prefix deployments: same note under the prefix → same-page", () => {
    const prefixed = "http://localhost:8080/mom/anchors";
    expect(classifyAnchorClick("#section-one", prefixed)).toBe(
      "same-page-anchor",
    );
    expect(classifyAnchorClick("#view:L3", prefixed)).toBe("app-fragment");
  });
});

describe("shared rendered-markdown click handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("location", { href: NOTE });
    vi.stubGlobal("CSS", { escape: vi.fn(value => value.replaceAll('"', '\\"')) });
  });
  afterEach(() => {
    document.body.innerHTML = "";
    document.querySelectorAll('meta[name="globnotes-prefix"]').forEach(node => node.remove());
    vi.unstubAllGlobals();
  });

  function click(href) {
    const link = document.createElement("a");
    link.setAttribute("href", href);
    const child = document.createElement("span");
    link.appendChild(child);
    return { target: child, preventDefault: vi.fn() };
  }

  it("ignores clicks outside links", async () => {
    const event = { target: document.createElement("p"), preventDefault: vi.fn() };
    await handleAnchorClick(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("leaves cross-page navigation to the browser", async () => {
    const event = click("/other-note#heading");
    await handleAnchorClick(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("scrolls decoded element ids without adding a router history entry", async () => {
    const target = document.createElement("h2");
    target.id = "section one";
    target.scrollIntoView = vi.fn();
    document.body.appendChild(target);
    const event = click("#section%20one");
    await handleAnchorClick(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(target.scrollIntoView).toHaveBeenCalledOnce();
    expect(router.push).not.toHaveBeenCalled();
  });

  it.each(["Source", "Edit", "View"])("scrolls to the sanitized #%s heading without routing", async (heading) => {
    const id = heading.toLowerCase();
    document.body.innerHTML = await renderWithPlugins(
      () => `<a href="#${id}" data-heading-link="">#${heading}</a><h2 id="${id}">${heading}</h2>`,
      { getPlugins: () => [] },
    );
    const target = document.getElementById(id);
    target.scrollIntoView = vi.fn();
    const event = { target: document.querySelector("a"), preventDefault: vi.fn() };
    await handleAnchorClick(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(target.scrollIntoView).toHaveBeenCalledOnce();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("falls back to escaped named anchors", async () => {
    const target = document.createElement("a");
    target.name = 'section"one';
    target.scrollIntoView = vi.fn();
    document.body.appendChild(target);
    const event = click("#section%22one");
    await handleAnchorClick(event);
    expect(CSS.escape).toHaveBeenCalledExactlyOnceWith('section"one');
    expect(target.scrollIntoView).toHaveBeenCalledOnce();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("tolerates a missing anchor target", async () => {
    const event = click("#missing");
    await expect(handleAnchorClick(event)).resolves.toBeUndefined();
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(router.push).not.toHaveBeenCalled();
  });

  it.each([
    ["/Doc", "#source"],
    ["/Doc", "#source:L3"],
    ["/work/Doc", "#edit"],
    ["/work/Doc", "#view"],
    ["/notes/Doc", "#view:L5"],
  ])("passes note route %s and fragment %s without the deployment prefix", async (route, hash) => {
    vi.stubGlobal("location", { href: `http://globnotes.home/notes${route}?option=1` });
    const meta = document.createElement("meta");
    meta.name = "globnotes-prefix";
    meta.content = "/notes";
    document.head.appendChild(meta);
    const event = click(hash);
    await handleAnchorClick(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(router.push).toHaveBeenCalledExactlyOnceWith(`${route}?option=1${hash}`);
  });
});
