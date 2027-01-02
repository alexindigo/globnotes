// SPDX-License-Identifier: LGPL-3.0-only
// What a list says while it has nothing to show. `status` is listRead.js's; an
// answered list (`ready`) has nothing to explain.

const NOTE_INDEX = {
  loading: "Loading the list of notes...",
  retrying: "The list of notes can't be loaded right now. Trying again...",
  failed: "The list of notes could not be loaded.",
};

const SIDEBAR = {
  retrying: "Your notes can't be loaded right now. Trying again...",
  failed: "Your notes could not be loaded.",
};

/** For the folders and Recent in the sidebar. */
export const sidebarText = status => SIDEBAR[status] ?? null;

/** For the lists that search the note index. */
export const noteIndexText = status => NOTE_INDEX[status] ?? null;

/** "No matching notes." is true only for an index that is loaded, and only
 * after something was typed. */
export function switcherEmptyText(status, query, resultCount) {
  if (resultCount) return null;
  return noteIndexText(status) ?? (query.trim() ? "No matching notes." : null);
}
