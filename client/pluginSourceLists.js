// SPDX-License-Identifier: LGPL-3.0-only
import { shallowRef } from "vue";
import { entryOf } from "./pluginSourceRows.js";
import { failureText, NOT_REACHED, outcomeOf } from "./pluginSourceText.js";

/** What each plugin source listed, in memory only. Nothing here reads by itself:
 * `read` is called after a press. A source is missing until it was read, else
 * `reading` (with its `last` list), `listed` or `failed`. */
export function createSourceLists({ browse, getCatalog, getSession, refresh }) {
  const lists = shallowRef(Object.freeze({})), reads = new Map();

  function set(source, state) {
    const { [source]: _, ...others } = lists.value;
    lists.value = Object.freeze(state ? { ...others, [source]: Object.freeze(state) } : others);
  }
  const lastOf = source => { const state = lists.value[source]; return state?.name === "listed" ? state : state?.last ?? null; };

  async function readList(source, signal, current, before) {
    try {
      const { commit, plugins } = await browse(source, { signal });
      if (!current()) return null;
      // What the vault has belongs to the list: a change of it makes the list's
      // offer old, also one while the list was read: nobody knows which of both
      // the server saw. A hidden page reads nothing; then what it had before.
      await refresh();
      const after = getCatalog() ?? before, unchanged = id => { const entry = entryOf(id, after); return entry === entryOf(id, before) ? entry : null; };
      return { name: "listed", commit, plugins, entries: Object.fromEntries(plugins.map(({ id }) => [id, unchanged(id)])) };
    } catch (error) {
      const { code, data, signIn } = outcomeOf(error);
      if (signIn) return lastOf(source);
      return { name: "failed", text: code ? failureText({ ...data, source: data.source ?? source }, { wholeSource: true }).text : NOT_REACHED };
    }
  }
  /** Returns the new state, also if a newer read brought it, or null after `stop`. */
  function read(source) {
    const own = { abort: new AbortController(), newer: null }, older = reads.get(source);
    if (older) { older.newer = own; older.abort.abort(); }
    reads.set(source, own);
    return own.done = finish(source, own);
  }
  async function finish(source, own) {
    const session = getSession(), current = () => reads.get(source) === own && session === getSession();
    const before = getCatalog();
    set(source, { name: "reading", last: lastOf(source) });
    const state = await readList(source, own.abort.signal, current, before);
    if (own.newer) return await own.newer.done;
    if (!current()) return null;
    reads.delete(source);
    set(source, state);
    return state;
  }
  /** Ends every read. What a source listed before stays. */
  function stop() {
    for (const [source, own] of [...reads]) { reads.delete(source); own.abort.abort(); set(source, lastOf(source)); }
  }
  return { snapshot: () => lists.value, read, stop };
}
