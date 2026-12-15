import { expect, test } from "vitest";
import { vaultLayout, vaultLocation, vaultUrls } from "../../shared/vault_urls.ts";
import { appRelativePath, notePath } from "../notePath.js";

test("named app, file and plugin URLs round-trip without adding a name to the note identity", () => {
  const layout = vaultLayout([{ name: "family_notes" }], 8);
  const prefix = "/base/app";
  const urls = vaultUrls(prefix, layout, "family_notes");
  expect(urls.note("cards/café.100% #1", "view:L2")).toBe("/base/app/family_notes/cards/caf%C3%A9.100%25%20%231#view%3AL2");
  const locate = (url) => vaultLocation(new URL(url, "http://globnotes.test"), prefix, layout);
  expect(locate(urls.note("cards/café.100% #1"))).toEqual({ kind: "vault", name: "family_notes", path: "cards/café.100% #1" });
  expect(urls.api("files", new URLSearchParams({ dir: "x/y", vault: "ignored" }))).toBe("/base/app/_/api/files?dir=x%2Fy&vault=family_notes");
  const fingerprint = "a".repeat(64);
  expect(urls.plugin("sample", "app.js", fingerprint)).toBe(`/base/app/_/plugins/sample/app.js?v=${fingerprint}&vault=family_notes`);
  expect(urls.brand("logo 2.svg")).toBe("/base/app/_/brand/logo%202.svg?vault=family_notes");
  expect(urls.mcp()).toBe("/base/app/_/mcp?vault=family_notes");
  expect(notePath("a/100%.md")).toBe("/a/100%25.md");
  expect(appRelativePath("/base/apple", prefix)).toBe("/base/apple");
});

test("Markdown URLs resolve locally without rewriting external URLs or bare fragments", () => {
  const urls = vaultUrls("/p", vaultLayout([{ name: "main" }], 3), "main");
  expect(urls.markdown("../résumé.pdf?download=1#page=2", "nested/note")).toBe("/p/main/r%C3%A9sum%C3%A9.pdf?download=1#page=2");
  expect(urls.markdown("/assets/photo%20id.png", "nested/note")).toBe("/p/main/assets/photo%20id.png");
  expect(urls.markdown("#heading", "nested/note")).toBe("#heading");
  expect(urls.markdown("https://other.test/attachment", "nested/note")).toBe("https://other.test/attachment");
});
