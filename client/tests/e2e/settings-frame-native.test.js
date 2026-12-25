import { describe, expect, it } from "vitest";
import { assertSettingRowMeasurements, pluginRowDefects } from "./settings-frame-native.mjs";

describe("short Settings row geometry", () => {
  const inline = { inline: true, delta: 0, inlineGap: 16, expectedColumnGap: 16, overflow: 0 };
  const reflow = { inline: false, endDelta: 0, rowGap: 8, expectedRowGap: 8, overflow: 0, delta: -30.5 };
  it("requires shared centerlines beside labels and structural next-line alignment after reflow", () => {
    expect(() => assertSettingRowMeasurements([inline, reflow])).not.toThrow();
  });
  it.each([
    { ...inline, delta: 8 },
    { ...inline, inlineGap: -4 },
    { ...reflow, endDelta: 8 },
    { ...reflow, rowGap: -4 },
    { ...reflow, rowGap: 24 },
    { ...reflow, overflow: 4 },
  ])("rejects misalignment, overlap, excess gaps and overflow: %j", measurement => {
    expect(() => assertSettingRowMeasurements([measurement])).toThrow("alignment/reflow");
  });
});

describe("plugin row geometry", () => {
  const box = (left, top, width, height) => ({ left, top, width, right: left+width, bottom: top+height });
  const wide = { row: box(0,0,600,68), lane: box(0,12,554,44), name: box(24,20,110,28), nameText: box(24,24,110,20),
    browser: box(142,24,102,20), browserGap: 8, action: box(423,12,131,44), toggle: box(562,19,38,30), clips: [] };
  const narrow = { ...wide, row: box(0,0,244,136), lane: box(0,12,198,112), name: box(24,12,110,30), nameText: box(24,17,110,20),
    browser: box(24,47,102,20), action: box(24,80,131,44), toggle: box(206,12,38,30) };
  const plain = { ...narrow, browser: null, browserGap: null, action: null };
  const cut = { ...plain, name: box(24,12,174,30), nameText: box(24,17,260,20) };
  it("accepts one line with room, controls under the name without it, and an ellipsis over the whole lane", () => {
    expect(pluginRowDefects(wide, { actionBelow: false })).toEqual([]);
    for (const row of [narrow, plain, cut]) expect(pluginRowDefects(row, { actionBelow: true })).toEqual([]);
  });
  it("accepts a row scrolled above the window", () => {
    const up = part => part && { ...part, top: part.top-500, bottom: part.bottom-500 };
    const scrolled = Object.fromEntries(["row", "lane", "name", "nameText", "action", "toggle"].map(key => [key, up(plain[key] ?? narrow[key])]));
    expect(pluginRowDefects({ ...plain, ...scrolled, action: up(box(24,50,131,44)) }, { actionBelow: true })).toEqual([]);
  });
  it.each([
    ["name squeezed", { ...cut, name: box(24,12,0,30) }, true],
    ["switch off the name line", { ...narrow, toggle: box(206,26,38,30) }, true],
    ["browser label misplaced", { ...narrow, browser: box(40,47,102,20) }, true],
    ["browser label misplaced", { ...narrow, lane: box(0,12,262,112), row: box(0,0,308,136), toggle: box(270,12,38,30) }, true],
    ["browser label cut off", { ...narrow, browser: box(24,47,180,20) }, true],
    ["Open settings misplaced", { ...narrow, action: box(0,80,131,44) }, true],
    ["Open settings misplaced", narrow, false],
    ["Open settings misplaced", wide, true],
    ["focus ring clipped", { ...wide, clips: ["plugin-row-lead"] }, false],
    ["outside row", { ...plain, row: box(0,0,230,54) }, true],
    ["overlap", { ...plain, name: box(24,12,190,30) }, true],
  ])("reports %s", (defect, row, actionBelow) => {
    expect(pluginRowDefects(row, { actionBelow })).toContain(defect);
  });
});
