// SPDX-License-Identifier: LGPL-3.0-only
import { ref, watch } from "vue";
import { apiErrorHandler, captureVaultResult, getNotes } from "./api.js";
import { identitySessionKey } from "./appSessionPolicy.js";
import { vaultPageTarget } from "./notePath.js";
import { params, searchSortOptions } from "./constants.js";
import { subscribeVaultNotes } from "./vaultNoteInvalidation.js";

export function quickAccessQuery(config) {
  // Delayed config and a hidden section must not send an invalid/unused query.
  if (config.quickAccessLimit === undefined || config.quickAccessHide) return null;
  return [
    config.quickAccessTerm,
    config.quickAccessSort,
    config.quickAccessSort === "title" ? "asc" : "desc",
    // The extra row determines whether to offer Show more.
    config.quickAccessLimit + 1,
  ];
}

export function quickAccessTarget(config, target) {
  return vaultPageTarget({ name: "search", query: {
    [params.searchTerm]: config.quickAccessTerm,
    [params.sortBy]: searchSortOptions[config.quickAccessSort],
  } }, target);
}

export function homeSearchTarget(input, target) {
  const term = input.trim();
  return term ? vaultPageTarget({ name: "search", query: { [params.searchTerm]: term } }, target) : null;
}

export function createQuickAccess({ config, getTarget, toast, loadNotes = getNotes, reportError = apiErrorHandler } = {}) {
  const notes = ref([]);
  const loaded = ref(false);
  const load = ref({ status: "loading" });
  let disposed = false, ticket = 0;

  async function init() {
    if (disposed) return;
    const own = ++ticket;
    const query = quickAccessQuery(config());
    if (!query) return;
    const current = captureVaultResult();
    try {
      const rows = await loadNotes(...query);
      if (disposed || own !== ticket || !current()) return;
      notes.value = rows;
      loaded.value = true;
      load.value = { status: "loaded" };
    } catch (error) {
      if (disposed || own !== ticket || !current()) return;
      loaded.value = true;
      load.value = { status: "failed" };
      reportError(error, toast);
    }
  }

  function snapshot() {
    return { notes: notes.value, loaded: loaded.value, load: load.value, moreTarget: quickAccessTarget(config(), getTarget?.()) };
  }

  const release = subscribeVaultNotes(init);
  const stop = watch(() => identitySessionKey(config()), () => {
    ticket++; notes.value = []; loaded.value = false; load.value = { status: "loading" };
    void init();
  }, { flush: "sync" });
  return { snapshot, init, dispose() { disposed = true; ticket++; release(); stop(); } };
}
