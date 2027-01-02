// SPDX-License-Identifier: LGPL-3.0-only
import { shallowRef } from "vue";
import { identityOwnerKey } from "../shared/identity_session.ts";
import { isVaultName, vaultLocation, vaultUrls } from "../shared/vault_urls.ts";
import { captureVaultTarget, createIdentityApi } from "./api.js";
import { resolveParticipants } from "./sessionActions.js";
import { activeTokenStorage } from "./tokenStorage.js";
import { readPathPrefix } from "./pathPrefix.js";
import { bindContext } from "./sessionContext.js";

const localOrigin = "http://globnotes.invalid";
const instancePages = new Set(["/_/login", "/_/setup", "/_/account"]);
const empty = Object.freeze({ layout: null, vaults: Object.freeze([]), canCreateVault: false });

export function logoVaultName(vaultSnapshot) {
  const name = vaultSnapshot?.selected?.name;
  return vaultSnapshot?.layout?.mode === "named" && typeof name === "string" ? name : "";
}

export function logoVaultSuffix(vaultSnapshot) {
  const name = logoVaultName(vaultSnapshot);
  return name ? `/${name}` : "";
}

function readRegistry(value) {
  const { layout, vaults, canCreateVault } = value ?? {};
  if (!["root", "named"].includes(layout?.mode) || !Number.isSafeInteger(layout.revision) || layout.revision < 0 ||
      !Array.isArray(vaults) || typeof canCreateVault !== "boolean") throw new TypeError("Invalid vault registry projection.");
  const ids = new Set(), names = new Set();
  const safe = [];
  for (const { id, name, status, capabilities } of vaults) {
    if (typeof id !== "string" || !id || typeof name !== "string" || !isVaultName(name) || ids.has(id) || names.has(name) ||
        layout.mode === "root" && name !== "globnotes" || !["active", "unavailable"].includes(status)) {
      throw new TypeError("Invalid vault registry entry.");
    }
    const projected = {};
    for (const key of ["canRead", "canEdit", "canManageVault"]) {
      if (typeof capabilities?.[key] !== "boolean") throw new TypeError("Invalid vault capability projection.");
      projected[key] = capabilities[key];
    }
    ids.add(id); names.add(name);
    safe.push(Object.freeze({ id, name, status, capabilities: Object.freeze(projected) }));
  }
  return Object.freeze({ layout: Object.freeze({ mode: layout.mode, revision: layout.revision }),
    vaults: Object.freeze(safe), canCreateVault });
}

/** Given the full instance-relative browser URL, never decoded router params. */
export function resolveVaultRoute(href, prefix, registry) {
  if (typeof href !== "string" || !href.startsWith("/") || /^\/[\\/]/.test(href) || !registry.layout) return { kind: "invalid" };
  const url = new URL(href, localOrigin);
  if (url.origin !== localOrigin) return { kind: "invalid" };
  const location = vaultLocation(url, prefix, registry.layout);
  if (location.kind === "picker" || location.kind === "invalid") return location;
  const query = url.search, hash = url.hash;
  if (location.kind === "app" && instancePages.has(location.path)) return { kind: "instance", path: location.path, query, hash };
  if (location.kind === "app" && location.target.kind === "malformed") return { kind: "invalid" };
  const name = location.kind === "vault" ? location.name : location.target.name;
  const entry = name && registry.vaults.find(vault => vault.name === name);
  if (!entry || entry.status !== "active" || !entry.capabilities.canRead) {
    return { kind: registry.layout.mode === "root" && location.kind === "vault" && !location.path ? "picker" : "unavailable" };
  }
  const target = captureVaultTarget({ ...entry, layout: registry.layout });
  const path = location.path;
  return { kind: location.kind === "vault" ? path ? "note" : "home" : "app", path, query, hash, target };
}

export function canonicalVaultRoute(route, target, prefix = "") {
  const urls = vaultUrls(prefix, target.layout, target.name);
  const query = new URLSearchParams(route.query);
  const href = route.kind === "app" ? urls.app(route.path.slice("/_/".length), query) : urls.note(route.path, undefined, query);
  return href + route.hash;
}

/** Owns the visible list and accepted route target, not instance credentials. */
export function createVaultState({ prefix = readPathPrefix(),
  io = createIdentityApi({ tokens: activeTokenStorage(), prefix }),
  captureCredential = () => activeTokenStorage().capture(),
  resolve = resolveParticipants, acceptProjection = () => true, liveProjection = () => null,
} = {}) {
  const registry = shallowRef(empty), selected = shallowRef(null);
  let disposed = false, latestRead, latestRoute, selection, principal = null, acceptedRoute;
  const pending = new Set();
  const owns = (entry, ticket) => !disposed && entry.credential() && entry === ticket();
  const currentScope = () => selection?.current() ? selection : null;
  function track(work) {
    const result = Promise.resolve().then(work);
    pending.add(result);
    result.then(() => pending.delete(result), () => pending.delete(result));
    return result;
  }
  function refresh(options) {
    if (disposed || options?.signal?.aborted) return Promise.resolve(false);
    const entry = latestRead = { credential: captureCredential(), promise: null };
    const live = () => !disposed && !options?.signal?.aborted && entry.credential();
    async function joinLatestRead() {
      if (!live()) return false;
      // Only the newest read can publish. An older caller can use that
      // result while its own credential and cancellation lifetime still hold.
      return await latestRead.promise.catch(() => false) && live();
    }
    entry.promise = track(async () => {
      if (entry !== latestRead) return joinLatestRead();
      if (!live()) return false;
      let value;
      try {
        value = await io.getVaults(options);
      } catch (error) {
        if (entry !== latestRead) return joinLatestRead();
        if (!live()) return false;
        throw error;
      }
      if (entry !== latestRead) return joinLatestRead();
      if (!live()) return false;
      const next = readRegistry(value), previous = registry.value;
      // Successive reads under the same credential cannot move backwards.
      if (principal?.() && previous.layout && next.layout.revision < previous.layout.revision) return false;
      principal = entry.credential;
      registry.value = next;
      return entry === latestRead ? live() : joinLatestRead();
    });
    return entry.promise;
  }
  function visibleRegistry() { return !disposed && principal?.() ? registry.value : empty; }
  const locate = href => resolveVaultRoute(href, prefix, visibleRegistry());
  function latestTarget() {
    const read = visibleRegistry();
    const id = selected.value?.id;
    const member = read.vaults.find(entry => entry.id === id && entry.status === "active" && entry.capabilities.canRead);
    return member ? captureVaultTarget({ ...member, layout: read.layout }) : null;
  }
  function canonical() {
    const target = latestTarget();
    return target ? canonicalVaultRoute(acceptedRoute, target, prefix) : null;
  }

  function select({ credential }, target, config) {
    // Retained work belongs to the account and vault, not one login.
    // Live route admissions and requests still check their credential.
    const previous = selection, ownerKey = identityOwnerKey(config);
    const lineage = previous?.ownerKey === ownerKey && previous.target?.id === target?.id ? previous.lineage : {};
    return selection = Object.freeze({ target, ownerKey, lineage, current: bindContext(() =>
      !disposed && selection?.lineage === lineage && credential()) });
  }

  /** Admits an address of the page that is already open (addressUpdates.js).
   * It shows nothing new, so the live session answers instead of the server:
   * it must still read the accepted vault, and the address must mean the open
   * page in it, or the note `path` that was just saved. The same address can
   * come to mean another note when the layout changes. */
  function admitAddress(href, path = acceptedRoute?.path) {
    if (disposed) return null;
    const entry = latestRoute = { credential: captureCredential() };
    const opened = selection, route = locate(href), target = route.target ?? null;
    function admissible() {
      const live = liveProjection();
      if (!owns(entry, () => latestRoute) || !opened || selection !== opened || !live) return null;
      const now = locate(href);
      if (["invalid", "unavailable"].includes(now.kind) || now.target?.id !== opened.target?.id || now.path !== path) return null;
      return !target || live.vaultId === target.id && live.capabilities?.canRead && !live.principal?.passwordChangeRequired ? live : null;
    }
    const projection = admissible();
    let committed = false;
    return projection && Object.freeze({ route: Object.freeze(route), target, projection, current: () => !!admissible(), commit() {
      const live = admissible();
      if (committed || !live) return false;
      committed = true;
      select(entry, target, live);
      acceptedRoute = route; selected.value = target;
      return true;
    } });
  }

  /** What the server says about an address: its vault's config, or the status
   * of this instance. */
  const readAddress = (target, current, options) => target
    ? io.bindVault(target, current, { candidate: true }).getConfig(options) : io.getStatus(options);

  /** The error if the server gives no usable answer about this address now,
   * else null. It admits nothing and leaves the route's admission alone: the
   * route asks for itself, later and again. An ended sign-in is its business. */
  async function checkError(href) {
    if (disposed) return null;
    const current = captureCredential();
    return await track(async () => {
      try {
        if (!visibleRegistry().layout) await refresh();
        await readAddress(locate(href).target, current);
        return null;
      } catch (error) {
        return disposed || !current() || (error.response?.status ?? error.status) === 401 ? null : error;
      }
    });
  }

  /** Asks the server whether this address may be shown. An error is not an
   * answer: it is reported as `checkFailed`, and the caller stays where it is. */
  function prepare(href, options) {
    if (disposed) return Promise.resolve(null);
    const entry = latestRoute = { credential: captureCredential() };
    return track(async () => {
      const ownsRoute = () => owns(entry, () => latestRoute);
      try {
        if (!ownsRoute()) return null;
        if (!visibleRegistry().layout && !await refresh(options) || !ownsRoute()) return null;
        const snapshot = visibleRegistry(), route = locate(href);
        if (["invalid", "unavailable"].includes(route.kind)) return null;
        const target = route.target ?? null;
        const current = () => ownsRoute() && visibleRegistry() === snapshot;
        const config = await readAddress(target, current, options);
        if (!current() || target && (config.vaultId !== target.id || !config.capabilities?.canRead)) return null;
        const previous = selection;
        if (!options?.departureSettled && previous?.target && previous.target.id !== target?.id && await resolve("switching vaults") !== "proceed") return null;
        if (!current() || selection !== previous) return null;
        let committed = false;
        return Object.freeze({ route: Object.freeze(route), target, projection: config, current, commit() {
          if (committed || !current() || selection !== previous) return false;
          committed = true;
          const scope = select(entry, target, config);
          if (acceptProjection(config, scope, previous) === false) {
            if (selection === scope) selection = previous;
            return false;
          }
          if (!scope.current()) return false;
          acceptedRoute = route;
          selected.value = target;
          return true;
        } });
      } catch (error) {
        if (!ownsRoute()) return null;
        // The session owns token retirement and any guest revalidation.
        if ((error.response?.status ?? error.status) === 401) {
          return Object.freeze({ authenticationRefused: true, current: ownsRoute });
        }
        return Object.freeze({ checkFailed: true, error, current: ownsRoute });
      }
    });
  }

  return Object.freeze({
    snapshot: () => Object.freeze({ ...visibleRegistry(), selected: currentScope()?.target ? selected.value : null }),
    currentScope, retainedTarget: () => selection?.target ?? null, latestTarget, locate, canonical, refresh, prepare, checkError, admitAddress,
    transportScope() {
      const retained = selection;
      if (disposed || !retained?.target) return null;
      return Object.freeze({ target: retained.target, current: () => !disposed && selection?.lineage === retained.lineage });
    },
    isDeparture(href) {
      const from = currentScope()?.target;
      const to = locate(href);
      return !!from && !["invalid", "unavailable"].includes(to.kind) && to.target?.id !== from.id;
    },
    hasWork: () => pending.size !== 0,
    settle: () => Promise.allSettled([...pending]),
    dispose() {
      disposed = true; latestRead = latestRoute = selection = principal = null;
      selected.value = null; registry.value = empty;
      return Promise.allSettled([...pending]);
    },
  });
}
