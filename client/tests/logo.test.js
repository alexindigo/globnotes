// SPDX-License-Identifier: LGPL-3.0-only
// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { createPinia } from "pinia";
import { afterEach, describe, expect, it } from "vitest";
import Logo from "../components/Logo.vue";
import { useGlobalStore } from "../globalStore.js";
import { logoVaultName, logoVaultSuffix } from "../vaultState.js";

enableAutoUnmount(afterEach);

function mountLogo(brand, props = {}) {
  const pinia = createPinia();
  useGlobalStore(pinia).config = { brand };
  return mount(Logo, { props, global: { plugins: [pinia] } });
}

// Rendered branding here; responsive geometry is checked in a real browser.
describe("Logo branding", () => {
  it("renders the configured wordmark alongside its artwork", () => {
    const view = mountLogo({ name: "my notes", accent: "#53c729", files: [] }, { responsive: true });
    expect(view.text()).toContain("my notes");
    expect(view.find("svg").exists()).toBe(true);
  });

  it("cannot inject SVG attributes from a non-hex configured accent", () => {
    const view = mountLogo({ name: "my notes", accent: '#123456" onload="window.brandXss=1', files: [] }, { responsive: true });
    expect(view.find("[onload]").exists()).toBe(false);
    expect(view.find("svg").exists()).toBe(true);
  });
});

it.each([
  ["root vault", { layout: { mode: "root" }, selected: { name: "globnotes" } }, ""],
  ["named vault", { layout: { mode: "named" }, selected: { name: "house_projects" } }, "/house_projects"],
  ["named picker or login", { layout: { mode: "named" }, selected: null }, ""],
  ["empty name", { layout: { mode: "named" }, selected: { name: "" } }, ""],
  ["non-string name", { layout: { mode: "named" }, selected: { name: 123 } }, ""],
  ["unavailable snapshot", null, ""],
])("formats the logo suffix for a %s", (_, state, suffix) => {
  expect(logoVaultSuffix(state)).toBe(suffix);
  expect(logoVaultName(state)).toBe(suffix.slice(1));
});

it("omits the suffix by default and whenever the prop is empty", async () => {
  const view = mountLogo({});
  expect(view.find("[data-vault-suffix]").exists()).toBe(false);
  await view.setProps({ vaultName: "house_projects" });
  expect(view.get("[data-vault-suffix]").text()).toBe("/house_projects");
  await view.setProps({ vaultName: "" });
  expect(view.find("[data-vault-suffix]").exists()).toBe(false);
});

it.each([
  ["bundled logo", {}, "svg"],
  ["custom brand name", { name: "Custom name" }, "svg"],
  ["uploaded logo", { files: ["logo.png"] }, "img"],
  ["uploaded logo and custom brand name", { name: "Custom name", files: ["logo.png"] }, "img"],
])("keeps the artwork, wordmark and suffix in one row for the %s", (_, brand, artwork) => {
  const view = mountLogo(brand, { vaultName: "house_projects", responsive: true });
  const suffix = view.get("[data-vault-suffix]");
  expect(suffix.text()).toBe("/house_projects");
  expect(suffix.classes()).toEqual(expect.arrayContaining(["truncate", "text-theme-text-very-muted"]));
  const row = view.get(".sm\\:flex");
  expect(suffix.element.parentElement).toBe(row.element);
  expect(row.classes()).toEqual(expect.arrayContaining(["flex", "hidden", "min-w-0", "items-center"]));
  expect(row.classes()).not.toContain("gap-2.5");
  const wordmark = suffix.element.previousElementSibling;
  if (brand.name) {
    expect(wordmark.textContent).toBe(brand.name);
    expect(wordmark.classList.contains("mr-2.5")).toBe(false);
  }
  const imageSlot = brand.name ? wordmark.previousElementSibling : wordmark;
  expect([...row.element.children]).toEqual(brand.name
    ? [imageSlot, wordmark, suffix.element]
    : [imageSlot, suffix.element]);
  expect(imageSlot.classList.contains("mr-2.5")).toBe(Boolean(brand.name));
  if (artwork === "svg") expect(imageSlot.querySelector("svg")?.getAttribute("width")).toBe(brand.name ? "36" : "208");
  else expect(imageSlot.getAttribute("src")).toMatch(/\/_\/brand\/logo\.png\?v=/);
  expect(view.get(".sm\\:hidden").find("[data-vault-suffix]").exists()).toBe(false);
});
