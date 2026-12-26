// SPDX-License-Identifier: LGPL-3.0-only

/** Which editor actions can work right now. The mounted editor says what it
 * can do; with no editor, none of them can. */

import { shallowRef } from "vue";
import { sourceActionMap } from "./sourceEditorActions.js";
import { wysiwygCommandMap, wysiwygToolbarActionMap } from "./wysiwygEditorActions.js";

export const SOURCE_ACTIONS = new Set(Object.keys(sourceActionMap));
export const RICH_ACTIONS = new Set([
  ...Object.keys(wysiwygCommandMap),
  ...Object.keys(wysiwygToolbarActionMap),
]);

const mounted = shallowRef(null);

/** Called by an editor when it mounts. Returns what to call when it goes. */
export function mountEditor(actions) {
  const entry = { actions };
  mounted.value = entry;
  return () => { if (mounted.value === entry) mounted.value = null; };
}

/** False for an action of the editors that the mounted one does not have. */
export function editorCanDo(action) {
  if (!SOURCE_ACTIONS.has(action) && !RICH_ACTIONS.has(action)) return true;
  return !!mounted.value?.actions.has(action);
}
