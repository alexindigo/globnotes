// SPDX-License-Identifier: LGPL-3.0-only
import { expect, it } from "vitest";
import { pageMessage, refusedText } from "../pageTexts.js";

it.each([
  ["a note", { note: "Backups" }, `"Backups" can't be opened right now. Please try again.`],
  ["a note with quotes in its name", { note: `The "new" one` }, `"The "new" one" can't be opened right now. Please try again.`],
  ["any other page", {}, "That page can't be opened right now. Please try again."],
  ["missing code", { codeLost: true }, "That page can't be opened right now. Please try again, or reload this page."],
  ["missing code of a note", { note: "Backups", codeLost: true }, "That page can't be opened right now. Please try again, or reload this page."],
])("says what can't be opened: %s", (_label, page, text) => expect(refusedText(page)).toBe(text));

it("the full-page message has a text of its own only while another try is coming", () => {
  expect(["waiting", "failed"].map(pageMessage)).toEqual(["globnotes can't be reached right now. Trying again...", null]);
});
