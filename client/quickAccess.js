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
  sessionKey = () => identitySessionKey(config()), canRead = () => true } = {}) {
  const notes = ref([]);
  const loaded = ref(false);
  const load = ref({ status: "loading" });
  let disposed = false, ticket = 0;
  let resultOwner = sessionKey();

  function current(own, scope, vaultCurrent) {
    return !disposed && own === ticket && scope === sessionKey() && canRead() && vaultCurrent();
  }

  async function init() {
    if (disposed || !canRead()) return;
    const own = ++ticket;
    const scope = sessionKey();
    const query = quickAccessQuery(config());
    if (!query) return;
    const vaultCurrent = captureVaultResult();
    try {
      const rows = await loadNotes(...query);
      if (!current(own, scope, vaultCurrent)) return;
      resultOwner = scope;
      notes.value = rows;
      loaded.value = true;
      load.value = { status: "loaded" };
    } catch (error) {
      if (!current(own, scope, vaultCurrent)) return;
      loaded.value = true;
      load.value = { status: "failed" };
      reportError(error, toast);
    }
  }

  function snapshot() {
    const visible = !disposed && resultOwner === sessionKey() && canRead();
    return { notes: visible ? notes.value : [], loaded: visible && loaded.value, load: load.value,
      moreTarget: quickAccessTarget(config(), getTarget?.()) };
  }

  const release = subscribeVaultNotes(init);
  function contextChanged() {
    ticket++; notes.value = []; loaded.value = false; load.value = { status: "loading" };
    if (!disposed && canRead()) void init();
  }
  function dispose() {
    disposed = true; ticket++; release(); stopSession();
  }
  const stopSession = watch([sessionKey, canRead], contextChanged, { flush: "sync" });
  return { snapshot, init, dispose };
}
