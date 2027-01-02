// SPDX-License-Identifier: LGPL-3.0-only
// What is said about a page that can't be opened.

/** The full-page message for a state of appShell.js. Null is the plain
 * "Loading Failed" of the loading indicator. */
export const pageMessage = state => state === "waiting" ? "globnotes can't be reached right now. Trying again..." : null;

export const PAGE_REFUSED = "That page can't be opened right now. Please try again.";
