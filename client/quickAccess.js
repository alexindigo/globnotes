// SPDX-License-Identifier: LGPL-3.0-only
import { computed, ref, watch } from "vue";
import { apiErrorHandler, captureVaultResult, getNotes } from "./api.js";
import { identitySessionKey } from "./appSessionPolicy.js";
import { createListRead } from "./listRead.js";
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

export function createIdentityQuickAccess({ session, ...adapters }) {
  return createQuickAccess({
    ...adapters,
    ...(session && {
      sessionKey: session.key,
      canRead: () => session.key() != null && session.snapshot().capabilities?.canRead === true,
    }),
  });
}

export function createQuickAccess({ config, getTarget, toast, loadNotes = getNotes, reportError = apiErrorHandler,
  sessionKey = () => identitySessionKey(config()), canRead = () => true, lifetime } = {}) {
  const notes = ref([]);
  // Whether `notes` was answered. Only then may Home say that there are none.
  const loaded = ref(false);
  let disposed = false, query = null;
  let resultOwner = sessionKey();
  const list = createListRead({ keepsAnswer: false, lifetime, failed: error => reportError(error, toast),
    async load(isCurrent) {
      const scope = sessionKey(), rows = await loadNotes(...query);
      if (!isCurrent()) return;
      resultOwner = scope;
      notes.value = rows;
      loaded.value = true;
    } });
  const load = computed(() => ({ status: list.status.value === "ready" ? "loaded" : list.status.value }));

  async function init() {
    if (disposed || !canRead()) return;
    query = quickAccessQuery(config());
    if (!query) return loaded.value ? list.stop() : list.clear();
    const scope = sessionKey(), vaultCurrent = captureVaultResult();
    await list.start(() => !disposed && scope === sessionKey() && canRead() && vaultCurrent());
  }

  function snapshot() {
    const visible = !disposed && resultOwner === sessionKey() && canRead();
    return { notes: visible ? notes.value : [], loaded: visible && loaded.value, load: load.value,
      moreTarget: quickAccessTarget(config(), getTarget?.()) };
  }

  const release = subscribeVaultNotes(init);
  function contextChanged() {
    list.clear(); notes.value = []; loaded.value = false;
    if (!disposed && canRead()) void init();
  }
  function dispose() {
    disposed = true; list.dispose(); release(); stopSession();
  }
  const stopSession = watch([sessionKey, canRead], contextChanged, { flush: "sync" });
  return { snapshot, init, dispose };
}
