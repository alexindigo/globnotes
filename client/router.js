import * as constants from "./constants.js";

import { createRouter, createWebHistory } from "vue-router";
import { vaultUrls } from "../shared/vault_urls.ts";

import { getConfig } from "./api.js";
import { activeTokenStorage } from "./tokenStorage.js";
import { appRelativePath, normalizeNoteRoute } from "./notePath.js";
import { publish, TOPICS } from "./bus/index.js";
import { setDocTitleBase } from "./title.js";
import { readPathPrefix } from "./pathPrefix.js";
import { canCreateNote } from "./noteCreation.js";
import { navigationCommitted, stageRouteCommitCheck } from "./routeCommitChecks.js";
import { createRouteSettlement } from "./routeSettlement.js";
import { onlyFragmentDiffers, takeAddressUpdate } from "./addressUpdates.js";
import { hasUnsavedWork, noteRouteHasWork, settleRouteDeparture } from "./sessionActions.js";
import { readLastVault, writeLastVault } from "./vaultPreferenceScope.js";
import { isReadableVault, resolveLastVaultRedirect } from "./vaultPickerState.js";
import { PAGE_CODE_LOST } from "./readRetry.js";

const pathPrefix = readPathPrefix();

/** Prepared guard; explicit sign-in and own-account never require vault read. */
export function createIdentityRouteGuard({ status, credentials, session = () => null, vaults = () => null,
  stage = () => {}, signIn = to => ({ name: "login", query: { redirect: to.fullPath } }) }) {
  return async (to, from, prepared = undefined) => {
    const owner = session();
    if (owner?.state.reloadRequired) return false;
    if (to.name === "login") return true;
    // A caret/fragment update is not a departure. If access has meanwhile
    // been lost, reject the update without routing the retained editor away.
    const fragmentOnly = to.name === "note" && onlyFragmentDiffers(to, from);
    // Unbound guards have no live projection to retire. Once bound, the app
    // session owns the entire 401 handoff, including the guest read.
    async function read(retry) {
      const tokens = credentials?.();
      const current = tokens?.capture() ?? (() => true);
      try {
        const config = await status();
        return { config, current };
      } catch (error) {
        if (!current()) return null;
        if (!retry || !tokens || error.response?.status !== 401) throw error;
        tokens.clearStoredToken();
        return read(false);
      }
    }
    // Root setup binds the session before Vue Router's first queued guard.
    // Both router and shell wait for the same startup request and guest retry.
    // Vue Router supplies `next` as the third argument for registered guards.
    const admission = typeof prepared === "function" ? undefined : prepared;
    const admitted = admission ?? (!owner ? await read(true) : owner.state.ready ? await owner.routeStatus()
      : await owner.load() && { config: owner.snapshot(), current: owner.capture() });
    const ownsAdmission = () => session() === owner && !!admitted?.current();
    if (!ownsAdmission()) return false;
    const allow = () => { stage(to, ownsAdmission); return true; };
    const current = admitted.config;
    if (fragmentOnly && (current.setupRequired || current.principal?.passwordChangeRequired || !current.capabilities.canRead)) return false;
    if (to.name === "account") return current.capabilities.canManageOwnAccount ? allow() : signIn(to);
    if (current.setupRequired) return to.name === "setup" ? allow() : { name: "setup", query: { redirect: to.fullPath } };
    if (to.name === "setup") return { name: "home" };
    if (current.principal?.passwordChangeRequired) return { name: "account" };
    if (to.name === "home" && current.principal?.kind === "account") return allow();
    if (to.name === "home" && admission?.route?.kind === "picker" && current.principal?.kind === "guest") {
      const registry = vaults()?.snapshot();
      return registry?.layout?.mode === "named" && registry.vaults.some(isReadableVault) ? allow() : signIn(to);
    }
    if (to.name === "new" && current.capabilities.canRead && !canCreateNote(current)) return { name: "home" };
    return current.capabilities.canRead ? allow() : current.principal?.kind === "account" ? { name: "account" } : signIn(to);
  };
}

/** Stage the creation witness alongside the admission for the same route. */
export async function navigateCreatedVault(router, path, { replace, force, vaultId, current }) {
  if (!current()) return false;
  const stop = router.beforeEach(to => {
    if (to.fullPath !== path) return;
    const allowed = () => current() && to.meta.vaultRoute?.target?.id === vaultId;
    stageRouteCommitCheck(router, to, allowed);
  });
  try {
    const failure = await router.push({ ...router.resolve(path), replace: Boolean(replace || force), force: Boolean(force) });
    return navigationCommitted(failure) && router.currentRoute.value.fullPath === path;
  } finally { stop(); }
}

/** The code of a page is loaded when it is first opened. A browser does not say
 * why that failed. Code that could not be fetched fails with a new error each
 * time; code that arrived and fails to run fails with the same one for good,
 * and is an error of our own. */
export function pageCode(load) {
  let previous;
  return () => load().catch(cause => {
    if (cause === previous) throw cause;
    previous = cause;
    throw Object.assign(new Error("The code of this page could not be loaded.", { cause }), { code: PAGE_CODE_LOST });
  });
}

const routes = [
    {
      path: "/",
      name: "home",
      component: pageCode(() => import("./views/Home.vue")),
    },
    {
      path: "/_/login",
      name: "login",
      component: pageCode(() => import("./views/LogIn.vue")),
      props: (route) => ({ redirect: route.query[constants.params.redirect] }),
    },
    {
      path: "/_/new",
      name: "new",
      component: pageCode(() => import("./views/Note.vue")),
    },
    { path: "/_/setup", name: "setup", component: pageCode(() => import("./views/Setup.vue")) },
    { path: "/_/account", name: "account", component: pageCode(() => import("./views/Account.vue")) },
    {
      path: "/_/search",
      name: "search",
      component: pageCode(() => import("./views/SearchResults.vue")),
      props: (route) => ({
        searchTerm: route.query[constants.params.searchTerm],
        sortBy: Number(route.query[constants.params.sortBy]) || undefined,
        folder: route.query[constants.params.folder] || undefined,
      }),
    },
    {
      path: "/_/conflicts",
      name: "conflicts",
      component: pageCode(() => import("./views/Conflicts.vue")),
    },
    {
      path: "/_/conflicts/:id",
      name: "conflict",
      component: pageCode(() => import("./views/Conflicts.vue")),
      props: true,
    },
    {
      // Notes live in the root URL space; paths may contain slashes.
      path: "/:path(.*)",
      name: "note",
      component: pageCode(() => import("./views/Note.vue")),
      props: route => ({ path: route.meta.vaultRoute?.path ?? route.params.path }),
    },
];

/** The same table handles both layouts. A step-8 shell can render its vault
 * home/picker slot using the accepted logical route in route.meta. */
export function createClientRouter({ prefix = pathPrefix, history = createWebHistory(prefix + "/"),
  session = () => null, vaults = () => null, publishFact = (...args) => publish(...args), setTitle = () => setDocTitleBase(),
  checkFailed = () => {}, started = () => {}, ended = () => {}, routeTable = routes } = {}) {
  const visited = new Map();
  const departure = createRouteSettlement(history, (to, from, position) => {
    const owner = vaults();
    const href = prefix + to.fullPath;
    const vaultRoute = owner?.locate(href);
    const previous = visited.get(position);
    if (owner && previous?.href === to.fullPath && previous.id !== (vaultRoute.target?.id ?? null)) {
      // A pop into a known old-layout URL must not open a different vault.
      // Unlike the active entry this historical URL is not ours to rewrite.
      return { settle: () => false };
    }
    // Preflight runs before the router guard admits and annotates the route.
    const destination = vaultRoute ? { ...to, meta: { ...to.meta, vaultRoute } } : to;
    const cross = owner?.isDeparture(href) === true;
    const leavesWork = noteRouteHasWork(destination);
    if (!cross && (to.fullPath === from.fullPath || !leavesWork)) return null;
    // Nobody is asked about unsaved work for a page that can't open.
    async function check() {
      const error = await owner.checkError(href);
      return error ? () => checkFailed(error, to) : null;
    }
    return { settle: () => settleRouteDeparture(cross),
      ...(owner && (leavesWork || hasUnsavedWork()) && { check }) };
  });
  const router = createRouter({ history: departure.history, routes: routeTable });
  departure.bind(router);
  const stages = new WeakMap();
  const identityGuard = createIdentityRouteGuard({ status: () => getConfig(), credentials: () => activeTokenStorage(), session, vaults,
    stage: (to, current) => stageRouteCommitCheck(router, to, current) });
  let preparingRoute;
  router.beforeEach(async (to, from) => {
    preparingRoute = to;
    started(to);
    const owner = vaults();
    if (owner) {
      const identity = session();
      if (identity?.state.reloadRequired || identity && !identity.state.ready && !await identity.load()) return false;
      const href = prefix + to.fullPath;
      const options = { departureSettled: true };
      // A page that can't be checked is refused and the open one stays. Only
      // the navigation the user still waits for is worth a message.
      const refuse = error => { if (preparingRoute === to) checkFailed(error, to); return false; };
      const addressUpdate = takeAddressUpdate(router, to, from);
      let admitted = addressUpdate ? owner.admitAddress(href, addressUpdate.path) : await owner.prepare(href, options);
      if (addressUpdate && !admitted) return false;
      if (vaults() !== owner) return false;
      if (admitted?.checkFailed) return refuse(admitted.error);
      if (!admitted || admitted.authenticationRefused) {
        if (!identity || (admitted ? !admitted.current() : owner.locate(href).kind !== "unavailable")) return false;
        const credential = identity.captureCredential();
        let status;
        try { status = await identity.routeStatus({ instanceOnly: true }); }
        catch (error) { return refuse(error); }
        if (!status?.current() || vaults() !== owner || session() !== identity) return false;
        admitted = credential() ? null : await owner.prepare(href, options);
        if (!status.current() || vaults() !== owner || session() !== identity) return false;
        if (admitted?.checkFailed) return refuse(admitted.error);
        if (!admitted || admitted.authenticationRefused) return identityGuard(to, from, status);
      }
      const route = admitted.route;
      if (route.kind === "note" && route.path.endsWith(".md")) {
        const { layout, name } = admitted.target;
        const canonicalPath = vaultUrls(prefix, layout, name).note(route.path.slice(0, -3));
        return { path: appRelativePath(canonicalPath, history.base), query: to.query, hash: to.hash, replace: true };
      }
      function checkIdentity() {
        if (!identity) return true;
        return identityGuard(to, from, {
          config: admitted.projection, current: () => admitted.current(), route: admitted.route,
        });
      }
      const result = await checkIdentity();
      // Keeping the address current never leads to another page.
      if (result !== true) return !addressUpdate && result;
      if (!admitted.current()) return false;
      if (route.kind === "picker" && !addressUpdate) {
        const accountId = admitted.projection?.principal?.kind === "account" ? admitted.projection.accountId : null;
        const rememberedId = readLastVault(prefix, accountId);
        const redirect = resolveLastVaultRedirect(to, owner.snapshot(), rememberedId, prefix);
        if (redirect) {
          const credential = identity?.captureCredential();
          const candidate = await owner.prepare(prefix + redirect.path, options);
          if (preparingRoute !== to || vaults() !== owner || session() !== identity || credential && !credential()) return false;
          if (candidate?.checkFailed) return refuse(candidate.error);
          if (candidate?.target?.id === rememberedId && candidate.current()) return redirect;
          // Preparing the candidate retired the original picker admission.
          admitted = await owner.prepare(href, options);
          if (admitted?.checkFailed) return refuse(admitted.error);
          if (vaults() !== owner || admitted?.route?.kind !== "picker" || !admitted.current()) return false;
          const fallback = await checkIdentity();
          if (fallback !== true) return fallback;
        }
      }
      to.meta.vaultRoute = admitted.route;
      stages.set(to, admitted);
      stageRouteCommitCheck(router, to, () => vaults() === owner && admitted.current());
      return true;
    }
    // Normalize legacy .md links without changing the active app's route rules.
    const normalized = normalizeNoteRoute(to);
    if (normalized) return normalized;
    return identityGuard(to, from);
  });

  // What a navigation throws: lost page code, or an error of our own.
  router.onError((error, to) => {
    console.error(error);
    if (preparingRoute === to) checkFailed(error, to);
  });

  router.afterEach((to, _from, failure) => {
    const admission = stages.get(to);
    stages.delete(to);
    if (!navigationCommitted(failure) || admission && !admission.commit()) return;
    if (admission?.target?.id && admission.target.layout?.mode === "named") {
      const accountId = admission.projection?.principal?.kind === "account" ? admission.projection.accountId : null;
      writeLastVault(prefix, accountId, admission.target.id);
    }
    if (admission && Number.isInteger(history.state.position)) {
      visited.set(history.state.position, { id: admission.target?.id ?? null, href: to.fullPath });
    }
    setTitle();
    const path = admission ? admission.route.kind === "note" ? admission.route.path : null : to.name === "note" ? to.params.path : null;
    const scope = admission?.target ? { vaultId: admission.target.id } : {};
    if (path) publishFact(TOPICS.NOTE_OPEN, { path, ...scope });
    if (to.name === "search" && to.query[constants.params.searchTerm]) {
      publishFact(TOPICS.SEARCH_PERFORM, { term: to.query[constants.params.searchTerm], ...scope });
    }
  });
  router.afterEach(to => ended(to));
  return router;
}

let routeSession, routeVaults, routePages;
const router = createClientRouter({ session: () => routeSession, vaults: () => routeVaults,
  checkFailed: (error, to) => routePages?.checkFailed(error, to), started: to => routePages?.started(to), ended: to => routePages?.ended(to) });
/** `pages` hears how navigations go: `started`, `ended` and `checkFailed`. */
export function bindIdentityRouteSession(session, vaults, pages) {
  routeSession = session;
  routeVaults = vaults;
  routePages = pages;
  return () => { if (routeSession === session) routeSession = routeVaults = routePages = null; };
}

export default router;
