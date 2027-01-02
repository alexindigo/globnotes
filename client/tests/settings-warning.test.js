// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { GLOBNOTES_LIGHT, GLOBNOTES_DARK, THEMES, setTheme } from "../themes.js";
import PluginInventorySettingsPage from "../components/PluginInventorySettingsPage.vue";

function luminance(hex) {
  const linear = hex.match(/[\da-f]{2}/gi).map(value => {
    const channel = parseInt(value, 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}
const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
const rgb = hex => hex.match(/[\da-f]{2}/gi).map(value => parseInt(value, 16)).join(" ");

describe("Settings warning theme contract", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn(() => ({ matches: false, addEventListener() {} }));
    document.documentElement.removeAttribute("style");
  });

  it("stamps the default warning through the real theme selection consumer", () => {
    setTheme("globnotes-light");
    expect(document.documentElement.style.getPropertyValue("--theme-warning")).toBe("146 64 14");
    setTheme("globnotes-dark");
    expect(document.documentElement.style.getPropertyValue("--theme-warning")).toBe("252 211 77");
  });

  it.each(THEMES.filter(theme => theme.mode))("$id inherits a contrast-qualified warning on both surfaces", theme => {
    const colors = { ...(theme.mode === "dark" ? GLOBNOTES_DARK : GLOBNOTES_LIGHT), ...theme.colors };
    expect(colors.warning, "theme-owned warning").toMatch(/^#[\da-f]{6}$/i);
    setTheme(theme.id);
    expect(document.documentElement.style.getPropertyValue("--theme-warning")).toBe(rgb(colors.warning));
    for (const surface of ["background", "background-elevated"]) {
      expect(contrast(colors.warning, colors[surface]), `${theme.id}/${surface} warning text`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(colors.warning, colors[surface]), `${theme.id}/${surface} warning border`).toBeGreaterThanOrEqual(3);
    }
  });

  it("keeps blocking text and trusted-browser disclosure at their actual inventory consumers", () => {
    const wrapper = mount(PluginInventorySettingsPage, { props: {
      groups: [{ id: "built-in", rows: [{ id: "warning-fixture", name: "Warning fixture", enabled: true, runsInBrowser: true, hasServer:true, pages:[],
        attention:[{key:"blocking",text:"Can block: save",tone:"warning"}] }] }],
      onAutoEnable: vi.fn(), onEnabled: vi.fn(), onReview: vi.fn(),
    } });
    expect(wrapper.find(".plugin-row-attention .text-theme-warning").text()).toContain("Can block: save");
    const browser = wrapper.find(".plugin-row-browser");
    expect(browser.text()).toBe("Runs in browser");
    expect(wrapper.find("[data-plugin-browser-badge]").exists()).toBe(false);
    expect(wrapper.find("[data-plugin-trust-notice]").text()).toContain("server code");
    wrapper.unmount();
  });

  it.each(THEMES.filter(theme => theme.mode))("$id keeps banner text readable on the warning tint", theme => {
    setTheme(theme.id);
    const token = name => document.documentElement.style.getPropertyValue(`--theme-${name}`).split(' ').map(Number);
    const warning = token('warning'), background = token('background');
    // SettingsSection's color-mix: 4% warning, 96% page surface (sRGB).
    const surface = background.map((channel, i) => Math.round(channel * 0.96 + warning[i] * 0.04));
    const hex = channels => '#' + channels.map(channel => channel.toString(16).padStart(2,'0')).join('');
    for (const role of ['warning', 'text', 'text-muted', 'danger']) {
      expect(contrast(hex(token(role)), hex(surface)), `${theme.id}/${role} on banner`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
