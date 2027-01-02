// SPDX-License-Identifier: LGPL-3.0-only
import { computed, ref, watch } from "vue";
import { captureVaultResult, getNotes, getTree } from "./api.js";
import { subscribe as subscribeToBus, TOPICS } from "./bus/index.js";
import { useGlobalStore } from "./globalStore.js";
import { createListRead } from "./listRead.js";
import { noteIndexText, sidebarText } from "./listTexts.js";
import { basenameOf } from "./notePath.js";
import { refreshNoteIndex } from "./noteIndex.js";
import { createReadRetry, isPassingReadFailure } from "./readRetry.js";
import * as sidebarPreferences from "./sidebarPreferences.js";
import { subscribeVaultNotes } from "./vaultNoteInvalidation.js";

function buildTree(titles) {
  const root = { folders: new Map(), notes: [] };
  for (const title of titles) {
    const parts = title.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const segment = parts[i];
      if (!node.folders.has(segment)) {
        node.folders.set(segment, {
          name: segment,
          path: parts.slice(0, i + 1).join("/"),
          folders: new Map(),
          notes: [],
        });
      }
      node = node.folders.get(segment);
    }
    node.notes.push({ path: title, name: basenameOf(title) });
  }
  return root;
}

function folderHasMatch(folder, filter) {
  if (folder.notes.some(note => note.path.toLowerCase().includes(filter))) return true;
  for (const sub of folder.folders.values()) {
    if (folderHasMatch(sub, filter)) return true;
  }
  return false;
}

/** Nothing is asked for, or shown, without a live session. */
export function createIdentitySidebarTree({ session, canBrowse = () => true, ...adapters }) {
  return createSidebarTree({
    ...adapters,
    canBrowse: () => canBrowse() && (!session || session.key() != null),
    ...(session && { sessionKey: session.key }),
  });
}

/** Lazy browse cache and full-index filtering for one mounted sidebar. */
export function createSidebarTree({
  loadTree = getTree,
  loadNotes = getNotes,
  notePaths = () => useGlobalStore().notePaths,
  indexStatus = () => useGlobalStore().noteIndexStatus,
  refreshIndex = refreshNoteIndex,
  canBrowse = () => true,
  sessionKey,
  preferences = sidebarPreferences,
  subscribe = subscribeToBus,
  lifetime,
} = {}) {
  const { expandedFolders: expanded, sidebarRecent: recentEnabled,
    sidebarVisible, sidebarPinned, setExpandedFolders, setSidebarRecent,
    setSidebarVisible, setSidebarPinned } = preferences;
  // Answered levels only. Without its level a folder is shown closed.
  const levels = ref({});
  const levelRequests = new Map();
  // Levels that are shown until a newer one arrives.
  const outdated = new Set();
  // Levels whose reply was lost. One repeat asks for all of them.
  const lostLevels = new Set();
  const levelRetry = createReadRetry(askForLostLevels, { lifetime });
  const rootStatus = ref("loading");
  // Folders the user opened before their level was there.
  const opening = new Set();
  let disposed = false;
  const filterVisible = ref(false);
  const filterText = ref("");
  const filterCollapsed = ref(new Set());
  const recentNotes = ref([]);
  const recent = createListRead({ lifetime, async load(isCurrent) {
    const results = await loadNotes("*", undefined, undefined, undefined);
    if (!isCurrent()) return;
    recentNotes.value = [...results]
      .sort((a, b) => b.lastModified - a.lastModified).slice(0, 5)
      .map(n => ({ path: n.path, name: basenameOf(n.path) }));
  } });
  const activePath = ref(null);
  const tree = computed(() => buildTree(notePaths() || []));

  const isFresh = path => !!levels.value[path] && !outdated.has(path);
  const isOpen = path => expanded.value.has(path) && !!levels.value[path];

  async function loadLevel(path) {
    if (disposed || !canBrowse() || isFresh(path)) return;
    // Each path has its own latest request. Invalidation retires every ticket,
    // including requests started by folder toggles and active-note ancestors.
    const ticket = {};
    const current = captureVaultResult();
    levelRequests.set(path, ticket);
    if (lostLevels.delete(path) && !lostLevels.size) levelRetry.begin();
    const isCurrent = () => current() && canBrowse() && levelRequests.get(path) === ticket;
    try {
      const data = await loadTree(path);
      if (isCurrent()) levelLoaded(path, data);
    } catch (error) {
      if (isCurrent()) levelFailed(path, error);
    } finally {
      if (isCurrent()) levelRequests.delete(path);
    }
  }

  function levelLoaded(path, data) {
    levels.value = { ...levels.value, [path]: data };
    outdated.delete(path);
    if (!lostLevels.size) levelRetry.reset();
    if (opening.has(path)) openFolder(path);
  }

  /** What is shown stays. Nothing stands in for a level that isn't there. */
  function levelFailed(path, error) {
    const again = isPassingReadFailure(error);
    if (again) {
      if (!lostLevels.size) levelRetry.failed(error);
      lostLevels.add(path);
    } else opening.delete(path);
    if (path === "") rootStatus.value = again ? "retrying" : "failed";
  }

  function askForLostLevels() {
    const paths = [...lostLevels];
    lostLevels.clear();
    for (const path of paths) {
      if (path === "" || expanded.value.has(path) || opening.has(path)) void loadLevel(path);
    }
  }

  function openFolder(path) {
    opening.delete(path);
    expanded.value.add(path);
    setExpandedFolders(expanded.value);
  }

  /** An outdated level is not worth keeping for a folder that is closed. */
  function dropOutdated(isDropped) {
    const dropped = [...outdated].filter(isDropped);
    if (!dropped.length) return;
    for (const path of dropped) outdated.delete(path);
    levels.value = Object.fromEntries(Object.entries(levels.value).filter(([path]) => !dropped.includes(path)));
  }

  function closeFolder(path) {
    opening.delete(path);
    expanded.value.delete(path);
    dropOutdated(one => one === path);
    setExpandedFolders(expanded.value);
  }

  async function toggleFolder(path) {
    if (disposed || !canBrowse()) return;
    if (filterText.value.trim()) {
      if (filterCollapsed.value.has(path)) filterCollapsed.value.delete(path);
      else filterCollapsed.value.add(path);
      filterCollapsed.value = new Set(filterCollapsed.value);
      return;
    }
    if (isOpen(path) || opening.has(path)) return closeFolder(path);
    opening.add(path);
    if (isFresh(path)) openFolder(path);
    else await loadLevel(path);
  }

  function collapseAll() {
    if (disposed || !canBrowse()) return;
    opening.clear();
    dropOutdated(path => path !== "");
    setExpandedFolders([]);
  }

  function setFilterText(text) {
    if (disposed) return;
    filterText.value = text;
    if (!text.trim()) filterCollapsed.value = new Set();
  }

  function toggleFilter() {
    if (disposed || !canBrowse()) return;
    filterVisible.value = !filterVisible.value;
    if (!filterVisible.value) {
      setFilterText("");
      filterCollapsed.value = new Set();
    }
  }

  // Depth-first, folders before notes; browse uses only fetched levels.
  const visibleRows = computed(() => {
    const rows = [];
    const filter = filterText.value.trim().toLowerCase();
    const walk = (node, depth) => {
      const folders = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
      for (const folder of folders) {
        if (filter && !folderHasMatch(folder, filter)) continue;
        const isExpanded = filter ? !filterCollapsed.value.has(folder.path) : expanded.value.has(folder.path);
        rows.push({ key: "f:" + folder.path, type: "folder", folder, depth, expanded: isExpanded });
        if (isExpanded) walk(folder, depth + 1);
      }
      const notes = [...node.notes].sort((a, b) => a.name.localeCompare(b.name));
      for (const note of notes) {
        if (filter && !note.path.toLowerCase().includes(filter)) continue;
        rows.push({ key: "n:" + note.path, type: "note", note, depth });
      }
    };
    const lazy = (path, depth) => {
      const level = levels.value[path];
      if (!level) return;
      const folders = [...level.folders].sort((a, b) => a.name.localeCompare(b.name));
      for (const folder of folders) {
        const isExpanded = isOpen(folder.path);
        rows.push({ key: "f:" + folder.path, type: "folder", folder, depth, expanded: isExpanded });
        if (isExpanded) lazy(folder.path, depth + 1);
      }
      // Filenames, never resolved display titles (including title-bearing entries).
      const notes = [...level.notes].map(t => {
        const path = typeof t === "string" ? t : t.path;
        return { path, name: basenameOf(path) };
      }).sort((a, b) => a.name.localeCompare(b.name));
      for (const note of notes) rows.push({ key: "n:" + note.path, type: "note", note, depth });
    };
    if (filter) walk(tree.value, 0);
    else lazy("", 0);
    return rows;
  });

  /** What stands in for the rows while there are none. The filter searches
   * the note index, so only an answered index can have no match. */
  function filesText() {
    if (filterText.value.trim()) return visibleRows.value.length ? null : noteIndexText(indexStatus());
    return levels.value[""] ? null : sidebarText(rootStatus.value);
  }

  async function loadRecentNotes() {
    if (disposed || !canBrowse()) return;
    const current = captureVaultResult();
    await recent.start(() => current() && canBrowse() && recentEnabled.value);
  }

  function toggleRecent() {
    if (disposed || !canBrowse()) return;
    setSidebarRecent(!recentEnabled.value);
    if (recentEnabled.value) loadRecentNotes();
  }

  function hydrateLevels() {
    loadLevel("");
    for (const path of new Set([...expanded.value, ...opening])) loadLevel(path);
  }

  function invalidateTree() {
    if (disposed || !canBrowse()) return;
    stopLevelReads();
    // Closed folders are read anew when they are opened; what is shown stays
    // until its new level is there.
    const shown = Object.keys(levels.value).filter(path => path === "" || expanded.value.has(path));
    levels.value = Object.fromEntries(shown.map(path => [path, levels.value[path]]));
    outdated.clear();
    for (const path of shown) outdated.add(path);
    hydrateLevels();
    if (recentEnabled.value) loadRecentNotes();
  }

  function stopLevelReads() {
    levelRequests.clear();
    lostLevels.clear();
    levelRetry.reset();
  }

  /** Nothing of one session or vault stays for the next. */
  function clearLists() {
    stopLevelReads();
    levels.value = {};
    outdated.clear();
    opening.clear();
    rootStatus.value = "loading";
    recent.clear();
    recentNotes.value = [];
  }

  function browsingChanged(available) {
    if (available) return;
    clearLists();
    filterVisible.value = false;
    setFilterText("");
  }

  const unsubscribers = [
    subscribe(TOPICS.NOTE_CREATE, invalidateTree),
    subscribe(TOPICS.NOTE_RENAME, invalidateTree),
    subscribe(TOPICS.NOTE_DELETE, invalidateTree),
    subscribeVaultNotes(invalidateTree, { subscribe }),
  ];

  const stopSession = sessionKey && watch(sessionKey, () => {
    clearLists();
    visibilityChanged(sidebarVisible.value);
  }, { flush: "sync" });

  function visibilityChanged(visible) {
    if (disposed) return;
    if (visible && canBrowse()) {
      hydrateLevels();
      if (!(notePaths() || []).length) refreshIndex();
      if (recentEnabled.value) loadRecentNotes();
    }
  }

  async function setActivePath(title) {
    if (disposed) return;
    activePath.value = title;
    if (!title || !canBrowse()) return;
    const current = captureVaultResult();
    const parts = title.split("/");
    for (let i = 1; i < parts.length; i++) {
      const path = parts.slice(0, i).join("/");
      await loadLevel(path);
      if (disposed || !canBrowse() || !current()) return;
      if (!expanded.value.has(path)) expanded.value.add(path);
    }
    setExpandedFolders(expanded.value);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stopSession?.();
    stopLevelReads();
    levelRetry.dispose();
    recent.dispose();
    for (const unsubscribe of unsubscribers) unsubscribe();
  }

  function snapshot() {
    const browse = canBrowse();
    return {
      sidebarVisible: sidebarVisible.value, sidebarPinned: sidebarPinned.value,
      recentEnabled: browse && recentEnabled.value, showSectionTitles: browse && recentEnabled.value,
      canCollapse: browse && expanded.value.size > 0, filterVisible: browse && filterVisible.value,
      filterText: browse ? filterText.value : "", recentNotes: browse ? recentNotes.value : [],
      activePath: browse ? activePath.value : null, visibleRows: browse ? visibleRows.value : [],
      filesText: browse ? filesText() : null,
      recentText: browse && !recentNotes.value.length ? sidebarText(recent.status.value) : null,
    };
  }

  return {
    snapshot, toggleFolder, collapseAll, setFilterText, toggleFilter,
    toggleRecent, browsingChanged, visibilityChanged, setActivePath, dispose,
    closeSidebar: () => { if (!disposed) setSidebarVisible(false); },
    openSidebar: () => { if (!disposed) setSidebarVisible(true); },
    togglePin: () => { if (!disposed) setSidebarPinned(!sidebarPinned.value); },
  };
}
