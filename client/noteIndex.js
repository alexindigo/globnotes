import { toRef } from "vue";
import { getNoteIndex } from "./api.js";
import { subscribe, TOPICS } from "./bus/index.js";
import { useGlobalStore } from "./globalStore.js";
import { createListRead } from "./listRead.js";
import { basenameOf } from "./notePath.js";
import { subscribeVaultNotes } from "./vaultNoteInvalidation.js";
import { createOperationOwner } from "./operationOwner.js";

const reportFailure = error => console.error("[noteIndex] refresh failed", error);

function publishIndex(store, entries) {
  store.notePaths = entries.map(entry => entry.path); store.noteMeta = entries;
  // Recents must not outlive a note (including external deletions).
  const paths = new Set(store.notePaths);
  store.recentlyOpened = store.recentlyOpened.filter(path => paths.has(path));
}

function bumpRecent(store, path, oldPath) {
  if (oldPath !== undefined && !store.recentlyOpened.includes(oldPath)) return;
  store.recentlyOpened = [path, ...store.recentlyOpened.filter(item => item !== path && item !== oldPath)].slice(0, 10);
}

/** Every reader of the index learns from the store whether it is loaded; the
 * repeats of a lost reply are listRead.js's. */
const createIndexRead = (store, options) => createListRead({ status: toRef(store, "noteIndexStatus"), ...options });

/** Prepared app-owned cache; retirement never touches a draft or editor. */
export function createIdentityNoteIndex({ sessionKey, canRead, read = getNoteIndex,
  store = useGlobalStore(), subscribeAction = subscribe, subscribeChanges = subscribeVaultNotes, failed = reportFailure, lifetime } = {}) {
  let identity = null, disposed = false, pending = null;
  const owns = key => !disposed && key !== null && key === identity && key === sessionKey() && canRead();
  const owner = createOperationOwner({ owner: Object.freeze({}),
    dispatch(intent) {
      if (intent.kind === "read") return read();
      const callback = intent.topic === TOPICS.NOTE_OPEN
        ? ({ path }) => { if (owns(identity)) bumpRecent(store, path); }
        : intent.topic === TOPICS.NOTE_RENAME ? ({ oldPath, newPath }) => {
          if (owns(identity)) bumpRecent(store, newPath, oldPath);
          return refresh();
        }
        : () => refresh();
      return { close: intent.topic === "changes" ? subscribeChanges(callback) : subscribeAction(intent.topic, callback) };
    },
    release: value => value?.close?.(),
    channels: {
      entries: { prepare: entries => ({ value: entries.map(entry => ({ ...entry })) }), deliver: entries => publishIndex(store, entries) },
    },
  });
  for (const topic of [TOPICS.NOTE_CREATE, TOPICS.NOTE_RENAME, TOPICS.NOTE_DELETE, TOPICS.NOTE_OPEN, "changes"]) {
    const operation = owner.operation();
    owner.dispatch(operation, { kind: "subscribe", topic }).catch(error => { if (!disposed) failed(error); });
  }
  const list = createIndexRead(store, { failed, lifetime, async load(current) {
    const operation = owner.operation();
    try {
      const { value } = await owner.dispatch(operation, { kind: "read" });
      owner.deliver(operation, "entries", value, current);
    } finally { await owner.release(operation); }
  } });
  function setSession(next) {
    if (disposed) return;
    list.clear(); identity = next;
    store.notePaths = []; store.noteMeta = []; store.recentlyOpened = [];
  }
  function refresh() {
    const key = sessionKey();
    if (!owns(key)) { list.stop(); return Promise.resolve(false); }
    const reading = pending = list.start(() => owns(key)).finally(() => { if (pending === reading) pending = null; });
    return reading;
  }
  return Object.freeze({ setSession, refresh, hasWork: () => !!pending || owner.hasWork(),
    settle: () => Promise.allSettled([pending, owner.settle()]),
    dispose() { if (!disposed) { setSession(null); disposed = true; list.dispose(); } return owner.dispose(); } });
}

let activeIndex, legacyRead;
export function bindNoteIndex(index) {
  legacyRead?.dispose();
  activeIndex = index;
  return () => { if (activeIndex === index) activeIndex = null; };
}
export function refreshNoteIndex() {
  if (activeIndex) return activeIndex.refresh();
  legacyRead?.dispose();
  const store = useGlobalStore();
  legacyRead = createIndexRead(store, { failed: reportFailure, async load(isCurrent) {
    const entries = await getNoteIndex();
    if (isCurrent()) publishIndex(store, entries);
  } });
  return legacyRead.start();
}

export function resolveNotePath(linkText) {
  const globalStore = useGlobalStore();
  const titles = globalStore.notePaths || [];
  const target = linkText.trim();
  // Exact title (path) match
  if (titles.includes(target)) {
    return target;
  }
  // Basename match, Obsidian-style (resolved vault-wide)
  const lower = target.toLowerCase();
  const matches = titles.filter(
    (title) => basenameOf(title).toLowerCase() === lower,
  );
  if (matches.length > 0) {
    return matches.sort()[0];
  }
  // Unresolved: use as written (the note may be created later)
  return target;
}


// Track recently opened notes for the quick switcher's empty-query state.
subscribe(TOPICS.NOTE_OPEN, ({ path }) => {
  if (!activeIndex) bumpRecent(useGlobalStore(), path);
});

// Recents follow renames by bumping to the front: renaming is fresh
// activity on the note, so it lands at the top (like a NOTE_OPEN),
// bounded and de-duplicated — present entries only.
subscribe(TOPICS.NOTE_RENAME, ({ oldPath, newPath }) => {
  if (!activeIndex) bumpRecent(useGlobalStore(), newPath, oldPath);
});
