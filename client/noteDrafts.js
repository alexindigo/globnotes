import { isCurrentTokenStored } from "./tokenStorage.js";
import { identityOwnerKey } from "../shared/identity_session.ts";

export function createIdentityNoteDraftStore({ prefix, identity, tokens, ...adapters }) {
  const owner = identityOwnerKey(identity());
  return createQualifiedDraftStore({ ...adapters, scope: JSON.stringify([prefix, owner]),
    isTokenStored: tokens.isCurrentTokenStored, isCurrent: () => identityOwnerKey(identity()) === owner });
}

const DRAFT_PREFIX = "globnotes:draft:";

function createQualifiedDraftStore({ local = localStorage, session = sessionStorage, scope, isTokenStored, isCurrent }) {
  const owned = new Map();
  const keyFor = path => `${DRAFT_PREFIX}identity:${encodeURIComponent(scope)}:${encodeURIComponent(path)}`;
  // This durable marker contains numbers only. Session-only text and its base
  // stay in session storage. A vanished tab does not itself retire anything.
  const markerKey = key => `${key}:history`;
  const decode = text => { try { return JSON.parse(text); } catch { return null; } };
  const history = key => decode(local.getItem(markerKey(key))) ?? { latest: 0, retired: -1 };
  function read(storage, key) {
    const record = decode(storage.getItem(key));
    return typeof record?.value === "string" && Number.isSafeInteger(record.order) ? { ...record, storage, key } : null;
  }
  const remove = record => record.storage.removeItem(record.key);
  function retire(key, order) {
    const old = history(key), retired = Math.max(old.retired, order);
    local.setItem(markerKey(key), JSON.stringify({ latest: old.latest, retired }));
    for (const storage of [local, session]) {
      const record = read(storage, key);
      if (record && record.order <= retired) remove(record);
    }
    if (owned.get(key)?.order <= retired) owned.delete(key);
  }
  function save(path, value, revision, base) {
    if (!isCurrent() || !path || typeof value !== "string") return;
    const key = keyFor(path), old = history(key);
    const storage = isTokenStored() ? local : session;
    const previous = owned.get(key), stored = read(storage, key);
    if (previous?.revision === revision && previous.storage === storage && previous.order === stored?.order &&
        previous.order > old.retired && stored.value === value && stored.base === base) return;
    const order = Math.max(old.latest, old.retired) + 1;
    // Reserve an order across both stores. Failed record replacement only
    // leaves an unused order, never a partial draft or a new retirement.
    local.setItem(markerKey(key), JSON.stringify({ ...old, latest: order }));
    storage.setItem(key, JSON.stringify({ value, base, order }));
    owned.set(key, { storage, key, value, revision, order, base });
  }
  function load(path, revision) {
    if (!path || !isCurrent()) return null;
    const key = keyFor(path), { retired } = history(key);
    const candidates = [read(local, key), read(session, key)].filter(record => record && record.order > retired);
    candidates.sort((a, b) => b.order - a.order);
    const selected = candidates[0];
    if (!selected) return null;
    const previous = owned.get(key);
    owned.set(key, { ...selected, revision: previous?.order === selected.order && previous.storage === selected.storage ? Math.min(previous.revision, revision) : revision });
    return selected.value;
  }
  function clear() {
    if (!isCurrent()) return;
    for (const [key, record] of owned) retire(key, record.order);
  }
  function clearClean() {
    if (!isCurrent()) return;
    for (const [key, record] of owned) {
      const stored = read(record.storage, key);
      if (stored?.order === record.order && stored.value === record.value) remove(record);
    }
    owned.clear();
  }
  function captureAcknowledgement(revision) {
    if (!isCurrent()) return;
    // A proposed path grants no ownership. Acknowledgements retire only the
    // exact generations loaded or written by this editor at submission time.
    const captured = [...owned.values()].filter(record => record.revision <= revision);
    return () => { if (isCurrent()) for (const { key, order } of captured) retire(key, order); };
  }
  function captureRecovery(path, revision) {
    const content = load(path, revision);
    if (content === null) return null;
    const record = owned.get(keyFor(path));
    return { path, content, base: record.base,
      clear() { if (isCurrent()) retire(record.key, record.order); } };
  }
  return { save, load, captureRecovery, base: path => owned.get(keyFor(path))?.base, clear, clearClean, captureAcknowledgement,
    clearAcknowledged(revision) { captureAcknowledgement(revision)?.(); }, release: () => owned.clear() };
}
// Bare legacy keys are ambiguous: these values belong to app modules, not drafts.
const APP_KEYS = new Set([
  "token", "defaultEditorMode", "expandedFolders", "sidebarRecent",
  "sidebarVisible", "sidebarPinned", "includeNested", "autoEnablePlugins",
  "pluginSwitches", "viewLineNumbers", "debug", "globnotes-theme",
  "globnotes-keybindings", "globnotes-keybindings-custom",
]);

function readDraft(storage, path, key) {
  const current = storage.getItem(key);
  if (current !== null || APP_KEYS.has(path) || path.startsWith(DRAFT_PREFIX)) {
    return current;
  }
  const legacy = storage.getItem(path);
  if (legacy === null) return null;
  // Migrate on first load, once per legacy record. Never overwrite a destination,
  // remove before copying, or claim ownership of conflicting/ambiguous bytes.
  storage.setItem(key, legacy);
  if (storage.getItem(key) === legacy && storage.getItem(path) === legacy) {
    storage.removeItem(path);
  }
  return storage.getItem(key);
}

/** Draft ownership belongs to one mounted note, across its path changes. */
export function createNoteDraftStore({
  local = localStorage,
  session = sessionStorage,
  isTokenStored = isCurrentTokenStored,
  scope = null, isCurrent = () => true,
} = {}) {
  const owned = new Map();
  const keyFor = path => scope === null ? DRAFT_PREFIX + path : `${DRAFT_PREFIX}identity:${encodeURIComponent(scope)}:${encodeURIComponent(path)}`;

  function save(path, content, revision) {
    if (!isCurrent()) return;
    const persisted = isTokenStored();
    if (typeof content !== "string" || !path) return;
    const storage = persisted ? local : session;
    const key = keyFor(path);
    storage.setItem(key, content);
    owned.set(`${persisted ? "local" : "session"}:${key}`, {
      storage, key, value: content, revision,
    });
  }

  function loadSelection(path, revision) {
    if (!path || !isCurrent()) return null;
    const key = keyFor(path);
    const localDraft = scope === null ? readDraft(local, path, key) : local.getItem(key);
    const sessionDraft = scope === null ? readDraft(session, path, key) : session.getItem(key);
    if (localDraft !== null) owned.set(`local:${key}`, {
      storage: local, key, value: localDraft, revision,
    });
    if (sessionDraft !== null) owned.set(`session:${key}`, {
      storage: session, key, value: sessionDraft, revision,
    });
    if (localDraft === null && sessionDraft === null) return null;
    const id = `${localDraft !== null ? "local" : "session"}:${key}`;
    return { id, record: owned.get(id) };
  }

  function load(path, revision) {
    return loadSelection(path, revision)?.record.value ?? null;
  }

  function removeExact(id, record) {
    const currentClaim = owned.get(id);
    if (!isCurrent() || (currentClaim && currentClaim !== record) || record.storage.getItem(record.key) !== record.value) return;
    record.storage.removeItem(record.key);
    if (owned.get(id) === record) owned.delete(id);
  }

  function captureRecovery(path, revision) {
    const selection = loadSelection(path, revision);
    if (selection === null) return null;
    const { id, record } = selection;
    return { path, content: record.value, base: undefined, clear() { removeExact(id, record); } };
  }

  function clear() {
    if (!isCurrent()) return;
    for (const [id, record] of owned) {
      removeExact(id, record);
      owned.delete(id);
    }
  }

  function clearAcknowledged(revision) {
    for (const [id, record] of owned) {
      if (record.revision <= revision) removeExact(id, record);
    }
  }

  // A different logical note releases ownership without erasing its drafts.
  return { save, load, captureRecovery, clear, clearAcknowledged, release: () => owned.clear() };
}
