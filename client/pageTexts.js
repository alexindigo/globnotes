// SPDX-License-Identifier: LGPL-3.0-only
// What is said about a page that can't be opened.

/** The full-page message for a state of appShell.js. Null is the plain
 * "Loading Failed" of the loading indicator. */
export const pageMessage = state => state === "waiting" ? "globnotes can't be reached right now. Trying again..." : null;

/** With another page on screen. `note` is the name of the refused note, if it
 * is one. Code that is missing can be gone for good: after an upgrade an old
 * page asks for files that the server no longer has. */
export function refusedText({ note = null, codeLost = false } = {}) {
  if (codeLost) return "That page can't be opened right now. Please try again, or reload this page.";
  return `${note === null ? "That page" : `"${note}"`} can't be opened right now. Please try again.`;
}
