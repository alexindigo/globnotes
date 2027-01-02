// SPDX-License-Identifier: LGPL-3.0-only
import { computed, ref, watch } from "vue";
import { apiErrorHandler, captureVaultResult, getNotes, rewriteRefs } from "./api.js";
import { publish as publishFact, TOPICS } from "./bus/index.js";
import { params, searchSortOptions } from "./constants.js";
import { directoryFromPath } from "./helpers.js";
import { tabSearch } from "./icons.js";
import { decodeRewriteFiles, folderSearchTarget, vaultPageTarget } from "./notePath.js";
import { createReadRetry } from "./readRetry.js";
import * as searchPreferences from "./searchPreferences.js";
import { subscribeVaultNotes } from "./vaultNoteInvalidation.js";
import { createOperationOwner } from "./operationOwner.js";
import { retiredContext } from "./sessionContext.js";
import { compareSearchTitles } from "./searchOrder.js";

export function createIdentitySearchResults({ session, ...adapters }) {
  return createSearchResults({
    ...adapters,
    ...(session && {
      sessionKey: session.key,
      canRead: () => session.key() != null && session.snapshot().capabilities?.canRead === true,
      canEdit: () => session.key() != null && session.snapshot().capabilities?.canEdit === true,
    }),
  });
}

const sameSearch = (a, b) => !!a && !!b &&
  ["term", "folder", "nested", "scope"].every(part => a[part] === b[part]);

/** Search policy and reference-rewrite work for one mounted result view. */
export function createSearchResults({
  query,
  rewriteFiles: initialRewriteFiles,
  navigate,
  toast,
  loadNotes = getNotes,
  rewrite = rewriteRefs,
  reportError = apiErrorHandler,
  publish = publishFact,
  preferences = searchPreferences,
  sessionKey = () => null, canRead = () => true, canEdit = () => true, lifetime,
} = {}) {
  const results = ref([]);
  const subdirMatches = ref([]);
  const rewriteFiles = ref(decodeRewriteFiles(initialRewriteFiles));
  const fixInProgress = ref(false);
  const load = ref({ status: "loading" });
  // The latest search and its repeated tries. A newer one replaces it.
  let series;
  // The search the rows are from, and the one whose answer is on screen.
  let shown = null, answered = null;
  const retry = createReadRetry(() => { if (series) void read(series); }, { lifetime });
  let disposed = false;
  let resultOwner = sessionKey();
  const rewriteOwner = sessionKey();
  const rewriteRetired = ref(false);
  function currentRead(scope, vaultCurrent) {
    return !disposed && scope === sessionKey() && canRead() && vaultCurrent();
  }
  function canRewrite(scope) {
    return !disposed && !rewriteRetired.value && canRead() && canEdit() &&
      scope === sessionKey() && scope === rewriteOwner;
  }
  const { includeNested, setIncludeNested } = preferences;
  let operations;
  const guarded = deliver => ({ prepare(value) {
    const captured = { ...value };
    const current = captured.write
      ? canRewrite(captured.scope) && captured.vaultCurrent()
      : captured.search === series && currentRead(captured.scope, captured.vaultCurrent);
    if (!current) void operations.release(captured.operation);
    return { value: captured };
  }, deliver });
  operations = createOperationOwner({ owner: Object.freeze({}),
    prepare(intent) {
      const captured = { ...intent, file: intent.file && { oldPath: intent.file.oldPath, newPath: intent.file.newPath } };
      const current = captured.kind === "rewrite"
        ? canRewrite(captured.scope) && captured.vaultCurrent()
        : currentRead(captured.scope, captured.vaultCurrent);
      if (!current) void operations.release(captured.operation);
      return { value: captured };
    },
    async dispatch(intent) {
      if (intent.kind === "rewrite") return rewrite(intent.file.oldPath, intent.file.newPath);
      const load = nested => Promise.resolve().then(() => {
        if (!currentRead(intent.scope, intent.vaultCurrent)) throw retiredContext();
        return loadNotes(intent.term, undefined, undefined, undefined, nested, intent.folder);
      });
      // A repeat asks only for what is still missing.
      const [direct, nested] = await Promise.allSettled([intent.rows ?? load(intent.nested), intent.nested ? [] : load(true)]);
      if (direct.status === "rejected") throw direct.reason;
      return { rows: direct.value, ...(nested.status === "rejected" ? { missing: nested.reason } : { subdirs: nested.value.map(result => result.path) }) };
    },
    channels: {
      results: guarded(value => {
        // "No Results" on screen for this search was an answer, and stays like one.
        const denied = sameSearch(answered, value.search) && load.value.status !== "loaded";
        resultOwner = value.scope; subdirMatches.value = value.subdirs; results.value = sortResults(value.data);
        shown = value.search;
        const found = results.value.length || currentSubdirs.value.length;
        if (!found && value.missing) {
          // Nothing here, but the folders below are unknown.
          if (!value.again) searchFailed(value.missing);
          else if (!denied) { answered = null; load.value = { status: "retrying" }; }
          return;
        }
        answered = value.search;
        load.value = found ? { status: "loaded" } : { status: "failed", message: "No Results", icon: tabSearch };
      }),
      lost: guarded(value => tryingAgain(value.search)),
      failed: guarded(value => searchFailed(value.error)),
      rewritten: guarded(value => publish(TOPICS.NOTE_REFS_REWRITTEN, { oldPath: value.file.oldPath, newPath: value.file.newPath })),
      row: guarded(value => { rewriteFiles.value = rewriteFiles.value.filter(file => file.oldPath !== value.file.oldPath); }),
    },
  });

  // Score means nothing for a "list everything" (*) search; default to path.
  const effectiveSortBy = computed(() => query().sortBy ??
    (query().searchTerm === "*" ? searchSortOptions.path : searchSortOptions.score));
  const sortByName = computed(() => ({
    [searchSortOptions.path]: "Path",
    [searchSortOptions.title]: "Title",
    [searchSortOptions.lastModified]: "Last Modified",
    [searchSortOptions.score]: "Score",
  })[effectiveSortBy.value]);

  const currentSubdirs = computed(() => {
    const folder = query().folder;
    const prefix = folder ? folder + "/" : "";
    const dirs = new Set();
    for (const path of subdirMatches.value) {
      if (folder && !path.startsWith(prefix)) continue;
      const rest = folder ? path.slice(prefix.length) : path;
      const idx = rest.indexOf("/");
      if (idx !== -1) dirs.add(prefix + rest.slice(0, idx));
    }
    return [...dirs].sort();
  });

  function folderTarget(folder) {
    return folderSearchTarget(folder, {
      [params.searchTerm]: query().searchTerm,
      [params.sortBy]: query().sortBy,
    });
  }

  function title(result) {
    if (result.pathHighlights) return result.pathHighlights;
    if (result.title) return result.title;
    const prefix = query().folder ? query().folder + "/" : "";
    return prefix && result.path.startsWith(prefix)
      ? result.path.slice(prefix.length) : result.path;
  }

  function sortResults(data) {
    if (effectiveSortBy.value === searchSortOptions.title) {
      return data.sort(compareSearchTitles);
    } else if (effectiveSortBy.value === searchSortOptions.path) {
      return data.sort((a, b) => a.path.localeCompare(b.path));
    } else if (effectiveSortBy.value === searchSortOptions.lastModified) {
      return data.sort((a, b) => b.lastModified - a.lastModified);
    }
    return data.sort((a, b) => b.score - a.score);
  }

  function reSortResults() {
    results.value = sortResults(results.value);
  }

  async function init() {
    if (disposed || !canRead()) return;
    const { searchTerm: term, folder } = query();
    const search = { term, folder, nested: includeNested.value, scope: sessionKey(), vaultCurrent: captureVaultResult() };
    // What is on screen for the same search stays until something newer has arrived.
    const stays = sameSearch(answered, search) || load.value.status === "retrying" && sameSearch(series, search);
    series = search;
    retry.reset();
    if (!stays) { answered = null; load.value = { status: "loading" }; }
    await read(search);
  }

  const isCurrent = search => search === series && currentRead(search.scope, search.vaultCurrent);

  async function read(search) {
    if (!isCurrent(search)) return;
    const operation = operations.operation();
    const deliver = (channel, value) => operations.deliver(operation, channel, { ...value, operation, search, scope: search.scope, vaultCurrent: search.vaultCurrent });
    try {
      const { value } = await operations.dispatch(operation, { ...search, kind: "read", operation });
      if (!isCurrent(search)) return;
      search.rows = value.rows;
      const again = !!value.missing && retry.failed(value.missing);
      if (!again) retry.reset();
      // Without the second read, folders that are shown for this search stay.
      const subdirs = value.subdirs ?? (sameSearch(shown, search) ? subdirMatches.value : []);
      deliver("results", { data: value.rows, subdirs, missing: value.missing, again });
    } catch (error) {
      if (isCurrent(search)) deliver(retry.failed(error) ? "lost" : "failed", { error });
    } finally { await operations.release(operation); }
  }

  /** An answer on screen for this search stays; rows of another one don't. */
  function tryingAgain(search) {
    if (sameSearch(answered, search)) return;
    if (!sameSearch(shown, search)) clearRows();
    load.value = { status: "retrying" };
  }

  function searchFailed(error) {
    answered = null;
    load.value = { status: "failed" };
    reportError(error, toast);
  }

  function clearRows() {
    results.value = []; subdirMatches.value = [];
    shown = answered = null;
  }

  function toggleNested() {
    if (disposed) return;
    setIncludeNested(!includeNested.value);
    return init();
  }

  function selectSort(sortBy) {
    // Preserve the existing sort-menu route (unscoped search).
    navigate(vaultPageTarget({ name: "search", query: {
      [params.searchTerm]: query().searchTerm,
      [params.sortBy]: sortBy,
    } }));
  }

  async function rewriteFile(file, scope, vaultCurrent) {
    if (!canRewrite(scope) || !vaultCurrent()) throw retiredContext();
    const operation = operations.operation("retained");
    try {
      await operations.dispatch(operation, { kind: "rewrite", file, operation, scope, vaultCurrent });
      const payload = { operation, scope, vaultCurrent, write: true, file };
      operations.deliver(operation, "rewritten", payload);
      operations.deliver(operation, "row", payload);
    } finally { await operations.release(operation); }
  }

  async function fixSingleRef(file) {
    const scope = sessionKey();
    const vaultCurrent = captureVaultResult();
    if (!canRewrite(scope) || !vaultCurrent()) return;
    fixInProgress.value = true;
    try {
      await rewriteFile(file, scope, vaultCurrent);
      if (!canRewrite(scope) || !vaultCurrent()) return;
      toast.add({ severity: "success", summary: "Fixed", detail: file.oldPath, life: 3000 });
    } catch (error) {
      if (canRewrite(scope) && vaultCurrent()) reportError(error, toast);
    } finally {
      if (!disposed) fixInProgress.value = false;
    }
  }

  async function fixAllRefs() {
    const scope = sessionKey();
    const vaultCurrent = captureVaultResult();
    if (!canRewrite(scope) || !vaultCurrent()) return;
    fixInProgress.value = true;
    const files = [...rewriteFiles.value];
    let fixed = 0;
    try {
      for (const file of files) {
        if (!canRewrite(scope) || !vaultCurrent()) return;
        try {
          await rewriteFile(file, scope, vaultCurrent);
          fixed++;
        } catch (error) {
          if (canRewrite(scope) && vaultCurrent()) reportError(error, toast);
        }
      }
      if (!canRewrite(scope) || !vaultCurrent()) return;
      const failed = files.length - fixed;
      toast.add(failed
        ? { severity: fixed ? "warn" : "error",
          summary: fixed ? "Partially fixed" : "References not fixed",
          detail: `${fixed} of ${files.length} references rewritten. ${failed} failed; failed references remain listed.`, life: 3000 }
        : { severity: "success", summary: "All fixed",
          detail: `${fixed} references rewritten.`, life: 3000 });
    } finally {
      if (!disposed) fixInProgress.value = false;
    }
  }

  function snapshot() {
    const visible = !disposed && resultOwner === sessionKey() && canRead();
    const editable = canRewrite(sessionKey());
    return {
      results: visible ? results.value : [],
      currentSubdirs: visible ? currentSubdirs.value : [],
      upTarget: folderTarget(directoryFromPath(query().folder) || undefined),
      effectiveSortBy: effectiveSortBy.value, sortByName: sortByName.value,
      includeNested: includeNested.value, load: load.value,
      rewriteFiles: editable ? rewriteFiles.value : [], fixInProgress: editable && fixInProgress.value,
    };
  }

  const menuItems = [
    { label: "Sort By: Score", command: () => selectSort(searchSortOptions.score) },
    { label: "Sort By: Path", command: () => selectSort(searchSortOptions.path) },
    { label: "Sort By: Title", command: () => selectSort(searchSortOptions.title) },
    { label: "Sort By: Last Modified", command: () => selectSort(searchSortOptions.lastModified) },
  ];
  function dispose() {
    disposed = true;
    series = undefined;
    retry.dispose();
    releaseVault();
    stopSession();
    stopEditing();
    return operations.dispose();
  }
  function contextChanged() {
    rewriteRetired.value = true;
    series = undefined; retry.reset(); clearRows();
    load.value = { status: "loading" };
    if (!disposed && canRead()) void init();
  }
  function editingChanged(allowed) {
    if (!allowed) rewriteRetired.value = true;
  }
  const stopSession = watch([sessionKey, canRead], contextChanged, { flush: "sync" });
  const stopEditing = watch(canEdit, editingChanged, { flush: "sync" });
  const releaseVault = subscribeVaultNotes(init);
  return { snapshot, init, toggleNested, reSortResults, folderTarget, title,
    selectSort, menuItems, fixSingleRef, fixAllRefs, dispose };
}
