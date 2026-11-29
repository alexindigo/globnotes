import { getNoteIndex } from "./api.js";
import { subscribe, TOPICS } from "./bus/index.js";
import { useGlobalStore } from "./globalStore.js";
import { basenameOf } from "./notePath.js";
import { subscribeVaultNotes } from "./vaultNoteInvalidation.js";
import { createOperationOwner } from "./operationOwner.js";

const RETRY_DELAYS = [1000, 3000, 8000];
const reportFailure = error => console.error("[noteIndex] refresh failed after retries", error);

function delayRetry(delay, signal) {
  return new Promise(resolve => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, delay);
    signal.addEventListener("abort", finish, { once: true });
  });
}

// All index readers use the same bounded retry schedule. A new refresh or
// session retires the original read's authority, including any delayed retry.
async function readWithRetry(readAndPublish, failed, current, signal, attempt = 0) {
  for (; current(); attempt++) {
    try { return await readAndPublish(); }
    catch (error) {
      if (!current()) return false;
      if (attempt >= RETRY_DELAYS.length) { failed(error); return false; }
      await delayRetry(RETRY_DELAYS[attempt], signal);
    }
  }
  return false;
}

function publishIndex(store, entries) {
  store.notePaths = entries.map(entry => entry.path); store.noteMeta = entries;
  // Recents must not outlive a note (including external deletions).
  const paths = new Set(store.notePaths);
  store.recentlyOpened = store.recentlyOpened.filter(path => paths.has(path));
  return true;
}

function bumpRecent(store, path, oldPath) {
  if (oldPath !== undefined && !store.recentlyOpened.includes(oldPath)) return;
  store.recentlyOpened = [path, ...store.recentlyOpened.filter(item => item !== path && item !== oldPath)].slice(0, 10);
}

/** Prepared app-owned cache; retirement never touches a draft or editor. */
export function createIdentityNoteIndex({ sessionKey, canRead, read = getNoteIndex,
  store = useGlobalStore(), subscribeAction = subscribe, subscribeChanges = subscribeVaultNotes, failed = reportFailure } = {}) {
  let identity = null, disposed = false, active;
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
  function cancelRefresh() { active?.controller.abort(); active = null; }
  function setSession(next) {
    if (disposed) return;
    cancelRefresh(); identity = next;
    store.notePaths = []; store.noteMeta = []; store.recentlyOpened = [];
  }
  function refresh() {
    cancelRefresh();
    const key = sessionKey();
    if (!owns(key)) return Promise.resolve(false);
    const entry = active = { controller: new AbortController() };
    const current = () => active === entry && owns(key);
    entry.pending = readWithRetry(async () => {
      const operation = owner.operation();
      try {
        const { value } = await owner.dispatch(operation, { kind: "read" });
        return owner.deliver(operation, "entries", value, current);
      } finally { await owner.release(operation); }
    }, failed, current, entry.controller.signal).finally(() => {
      if (active === entry) active = null;
    });
    return entry.pending;
  }
  return Object.freeze({ setSession, refresh, hasWork: () => !!active || owner.hasWork(),
    settle: () => Promise.allSettled([active?.pending, owner.settle()]),
    dispose() { if (!disposed) { setSession(null); disposed = true; } return owner.dispose(); } });
}

let activeIndex, legacyRead;
export function bindNoteIndex(index) {
  legacyRead?.abort();
  activeIndex = index;
  return () => { if (activeIndex === index) activeIndex = null; };
}
export function refreshNoteIndex(attempt = 0) {
  if (activeIndex) return activeIndex.refresh();
  legacyRead?.abort();
  const entry = legacyRead = new AbortController(), store = useGlobalStore();
  const current = () => !entry.signal.aborted && !activeIndex;
  return readWithRetry(async () => {
    const entries = await getNoteIndex();
    return current() && publishIndex(store, entries);
  }, reportFailure, current, entry.signal, attempt);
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
