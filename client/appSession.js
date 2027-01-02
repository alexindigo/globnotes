// SPDX-License-Identifier: LGPL-3.0-only
import { reactive, readonly, ref } from "vue";
import { createIdentityApi } from "./api.js";
import { applyBrandToDocument } from "./brand.js";
import { stopPluginRuntime } from "./pluginRuntime.js";
import { hasUnsavedWork, resolveParticipants, retainUnsavedWork } from "./sessionActions.js";
import { createIdentityReauthentication } from "./reauthentication.js";
import { createIdentityTokenStorage } from "./tokenStorage.js";
import { identitySessionKey } from "./appSessionPolicy.js";
import { createOperationOwner } from "./operationOwner.js";
import { createSessionContext } from "./sessionContext.js";

/** Prepared capability session. Draft/wire participants outlive live access.
 * Recovery reads belong to the credential attempt, not its retired stream key. */
export function createIdentityAppSession({ config, setConfig, tokens = createIdentityTokenStorage(),
  transport, http, resolve = resolveParticipants, startRuntime = () => {}, stopRuntime = stopPluginRuntime,
  readConfig: readProjection = (io, options) => io.getConfig(options),
  captureVault, latestVault,
  setChangesSession = () => {}, setBrowseSession = () => {}, clearBrowseData = () => {}, refreshNotes = () => {},
  applyBrand = applyBrandToDocument, navigate = () => {}, failed = () => {}, loggedOut = () => {},
  reloadPage = () => window.location.reload(),
  recover, outage = () => {}, retainedWork = hasUnsavedWork, reauthenticate, currentRoute = () => null } = {}) {
  const ready = ref(false), valid = ref(false), reloadRequired = ref(null);
  let latestRead, transitionPending = null, documentAccount = null, locking = false, loginProof = null;
  let acceptedSignIn = null, releaseRecovery = null, authorityRead = null, credentialHandoff = null;
  let initialLoad, startup, credentialInitialized = false, projectedCredential = () => false;
  function cancelSignIn() { const previous = acceptedSignIn; acceptedSignIn = null; previous?.resolve(null); }
  function matchesSignIn(fresh) {
    const own = acceptedSignIn;
    return !!own && own.current() &&
      fresh.principal?.kind === "account" && fresh.principal.login === own.login &&
      (!own.accepted || own.accepted.id === fresh.principal.id && own.accepted.generation === fresh.sessionGeneration);
  }
  function completeSignIn() {
    const own = acceptedSignIn, fresh = config();
    if (!valid.value || !matchesSignIn(fresh)) return;
    own.accepted = { id: fresh.principal.id, generation: fresh.sessionGeneration };
    const current = own.current.bind(() => acceptedSignIn, () => config().principal?.id, () => config().sessionGeneration);
    own.resolve(Object.freeze({ principal: Object.freeze({ ...fresh.principal }), current: () => valid.value && current() }));
  }
  const key = () => valid.value && projectedCredential() ? JSON.stringify([context.generation, identitySessionKey(config())]) : null;
  const context = createSessionContext({ key, tokens, isOpen: () => !reloadRequired.value });
  const unavailable = () => context.disposed || locking || !!reloadRequired.value;
  const { capture, captureCredential } = context;
  const recoveryDialog = createIdentityReauthentication();
  const requestReauthentication = reauthenticate ?? recoveryDialog.request;
  const captureReauthentication = reauthenticate ? () => reauthenticate : recoveryDialog.captureAutomatic;
  let credentialRecovery = captureReauthentication();
  const io = transport ?? createIdentityApi({ http, context, onAuthorityFailure: authorityChanged });
  const attempt = createOperationOwner({ owner: Object.freeze({}),
      dispatch: intent => intent === "logout" ? resolve("logout") : intent === "login" ? resolve("login") :
        intent?.kind === "accepted-sign-in" ? intent.accepted : readProjection(io, intent?.options),
      cancel: cancelSignIn,
      channels: {
        config: { deliver: value => { value.accepted = adopt(value.fresh, value.onTransition); } },
        failed: { deliver: failed },
        navigate: { deliver: value => { value.navigation = navigate(value.target); } },
      },
    });
  function withdrawCapabilities(current) {
    if (!current()) return false;
    const previous = config(), names = Object.keys(previous?.capabilities ?? {});
    if (ready.value && names.some(name => previous.capabilities[name] === true)) {
      setConfig({ ...previous, capabilities: Object.fromEntries(names.map(name => [name, false])) });
    }
    return current();
  }
  function retire({ preserveSignIn = false, onTransition = () => {}, closing = false, withdraw = false } = {}) {
    if (context.disposed && !closing) return false;
    const current = closing ? () => true : context.advanceProjection();
    onTransition(current);
    if (!preserveSignIn) cancelSignIn();
    const release = releaseRecovery; releaseRecovery = null;
    loginProof = null;
    valid.value = false;
    // Every external callback may replace the credential or projection.
    if (!current()) return false;
    release?.(); if (!current()) return false;
    stopRuntime(); if (!current()) return false;
    setChangesSession(null); if (!current()) return false;
    setBrowseSession(null); if (!current()) return false;
    clearBrowseData(); if (!current()) return false;
    // Retiring live operations does not replace the retained document's config.
    // Only authority loss or sign-out withdraws its published capabilities.
    return withdraw ? withdrawCapabilities(current) : current();
  }
  function adopt(fresh, onTransition = () => {}) {
    if (unavailable()) return false;
    if (!fresh?.capabilities || !fresh.principal || !fresh.sessionGeneration) throw new Error("Invalid identity projection.");
    const account = fresh.principal.kind === "account" ? fresh.accountId ?? fresh.principal.id : null;
    if (documentAccount !== null && account !== null && account !== documentAccount) {
      // The next account never receives a live projection in this document.
      // Flush while the outgoing editor still owns its original storage scope.
      locking = true;
      try { if (valid.value) retainUnsavedWork(); retire(); }
      finally {
        const login = fresh.principal.login;
        reloadRequired.value = Object.freeze({ detail: `You're now signed in as ${login}. Reload to continue.`, actionLabel: "Reload", action: reload });
        locking = false;
      }
      return false;
    }
    const changed = key() === null || identitySessionKey(fresh) !== identitySessionKey(config());
    let adopting = context.captureTransition();
    if (changed && !retire({ preserveSignIn: matchesSignIn(fresh), onTransition: current => { adopting = current; onTransition(current); } })) return false;
    if (acceptedSignIn && !matchesSignIn(fresh)) cancelSignIn();
    projectedCredential = captureCredential();
    setConfig(fresh); if (!adopting()) return false;
    valid.value = true; if (!adopting()) return false;
    ready.value = true; if (!adopting()) return false;
    // Guest recovery retires the live principal, not this document's named owner.
    if (account !== null) documentAccount = account;
    if (fresh.capabilities.canRead) {
      applyBrand(fresh.brand); if (!adopting()) return false;
      if (changed) {
        setBrowseSession(key()); if (!adopting()) return false;
        startRuntime(key()); if (!adopting()) return false;
        setChangesSession(key()); if (!adopting()) return false;
        refreshNotes();
      }
    }
    if (adopting()) completeSignIn();
    return adopting();
  }
  function retainAndRetire(current, options) {
    retainUnsavedWork();
    return current() && retire({ ...options, withdraw: true });
  }
  const activeHandoff = () => credentialHandoff?.current() ? credentialHandoff : null;
  function deferAuthorityCheck(handoff = activeHandoff()) {
    if (!handoff?.current()) return false;
    handoff.deferred = true;
    return true;
  }
  function clearRefusedCredential(current) {
    if (!current() || deferAuthorityCheck() || !retainAndRetire(current)) return null;
    const clearing = context.advanceCredential();
    tokens.clearStoredToken();
    return clearing() ? context.captureTransition() : null;
  }
  function beginRecovery() {
    if (!recover || releaseRecovery || context.disposed) return;
    if (valid.value && !retainAndRetire(capture(), { preserveSignIn: true })) return;
    const current = context.captureTransition();
    // Reserve before an injected reconnect owner can immediately revalidate.
    const slot = { release: null }; releaseRecovery = () => slot.release?.();
    const release = recover({ current, async revalidate(signal) {
      if (await refresh({ recovery: true, signal })) return "accepted";
      return current() ? "retry" : "retired";
    } });
    if (current() && releaseRecovery) slot.release = release;
    else release();
  }
  function admitStartup() {
    if (!initialLoad) {
      const entry = startup = {};
      initialLoad = new Promise((resolve, reject) => Object.assign(entry, { resolve, reject }));
      // A refresh can be the first startup consumer; it reports its own
      // error even if no caller has joined the startup result yet.
      initialLoad.catch(() => {});
      // Join any refresh admitted after load() was requested. The common
      // read admission restores credentials before capturing the request.
      queueMicrotask(() => {
        if (startup === entry && !entry.read) void refresh();
      });
    }
    return initialLoad;
  }
  function load() {
    return context.disposed ? Promise.resolve(false) : admitStartup();
  }
  function refresh(options) {
    if (!ready.value && !unavailable()) admitStartup();
    const entry = startup, read = latestRead = {};
    if (entry) entry.read = read;
    const pending = readConfig(read, { ...options, initial: !!entry });
    if (entry) {
      const finish = (deliver, result, started) => {
        if (startup !== entry || entry.read !== read) return;
        startup = null;
        // A start without success is over: the next caller starts again.
        if (!started) initialLoad = null;
        deliver(result);
      };
      pending.then(result => finish(entry.resolve, result, result), error => finish(entry.reject, error, false));
    }
    return pending;
  }
  async function readConfig(read, { recovery = false, initial = false, guestRetry = false, signal } = {}) {
    if (unavailable()) return false;
    if (!credentialInitialized) {
      credentialInitialized = true;
      if (!ready.value) tokens.loadStoredToken?.();
    }
    if (unavailable() || latestRead !== read) return false;
    const current = context.captureTransition().bind(() => latestRead);
    const owner = attempt, operation = owner.operation("recovery", current);
    let failureCurrent = current;
    const requestRecovery = credentialRecovery;
    try {
      const response = await owner.dispatch(operation, { kind: "config", options: { signal } });
      const receipt = { fresh: response.value, onTransition: next => { failureCurrent = next.bind(() => latestRead); } };
      if (!owner.deliver(operation, "config", receipt) || !receipt.accepted) return false;
      return true;
    } catch (error) {
      if (!failureCurrent()) return false;
      const status = error.response?.status ?? error.status;
      if (initial && !guestRetry && status === 401 && tokens.getStoredToken()) {
        if (!clearRefusedCredential(failureCurrent)) return false;
        return await refresh({ guestRetry: true, signal });
      }
      if (!initial && (status === 401 || recovery && status === 403)) {
        if (status !== 401 || deferAuthorityCheck()) { retainAndRetire(failureCurrent); return false; }
        const completing = clearRefusedCredential(failureCurrent);
        if (!completing?.()) return false;
        if (retainedWork()) { if (completing()) requestRecovery(); }
        else {
          if (!completing()) return false;
          ready.value = true;
          const route = currentRoute();
          if (route?.name !== "login") owner.deliver(operation, "navigate", { target: { name: "login", ...(route?.fullPath ? { query: { redirect: route.fullPath } } : {}) } }, completing);
        }
        return false;
      }
      // A loaded outage retires disclosure, not the initial-load error screen.
      // Logout/recovery already retired it; do not invalidate that original
      // completion merely because its anonymous revalidation is unavailable.
      if (ready.value) {
        if (valid.value ? !retainAndRetire(failureCurrent, { preserveSignIn: true }) : !withdrawCapabilities(failureCurrent)) return false;
        const recovering = context.captureTransition();
        if (!recovery) { outage(error); if (recovering()) beginRecovery(); }
      }
      else owner.deliver(operation, "failed", error, failureCurrent);
      if (recovery) throw error;
      if (!releaseRecovery) cancelSignIn();
      return false;
    } finally { await owner.release(operation); }
  }
  async function routeStatus({ instanceOnly = false } = {}) {
    if (unavailable()) return null;
    const current = context.captureTransition(), requestRecovery = credentialRecovery;
    const readStatus = instanceOnly ? () => io.getStatus() : () => readProjection(io);
    try {
      const fresh = await readStatus();
      return current() ? { config: fresh, current } : null;
    } catch (error) {
      if (!current()) return null;
      if ((error.response?.status ?? error.status) !== 401 || !tokens.getStoredToken()) throw error;
      const guest = clearRefusedCredential(current);
      if (!guest?.()) return null;
      const recovering = retainedWork();
      if (recovering && guest()) requestRecovery();
      if (!guest()) return null;
      try {
        const fresh = await readStatus();
        // A guest response cannot reopen a route over an editor retained for
        // recovery. Its owner stays retired until sign-in restores authority.
        if (!guest() || recovering || !adopt(fresh)) return null;
        return { config: fresh, current: capture() };
      } catch (retryError) { if (guest() && !recovering) throw retryError; return null; }
    }
  }
  async function beforeSignIn() {
    if (unavailable()) return false;
    // A named account can obtain new proof without asking the old editor to
    // save/discard; its actual account id is verified by the config response.
    if (documentAccount !== null && config().principal?.kind === "account") return true;
    const current = captureCredential(), owner = attempt, operation = owner.operation("live", current);
    try { return (await owner.dispatch(operation, "login")).value === "proceed" && current(); }
    finally { await owner.release(operation); }
  }
  function replaceCredential(write) {
    if (unavailable()) return false;
    const current = context.captureTransition();
    if (valid.value) retainUnsavedWork();
    if (!current() || !retire()) return false;
    const installing = context.advanceCredential();
    credentialRecovery = captureReauthentication();
    // A sign-in owns the credential from installation onward. No subsequent
    // startup consumer may substitute a value from remembered storage.
    credentialInitialized = true;
    return write() !== false && installing();
  }
  const acceptToken = (token, persist) => replaceCredential(() => tokens.storeToken(token, persist));
  const stopSharedSignIn = tokens.subscribeSharedSignIn?.(token => {
    if (replaceCredential(() => tokens.acceptSharedSignIn(token))) void refresh();
  });
  function signIn(token, { persist = false, login } = {}) {
    if (unavailable() || token !== tokens.getStoredToken() && !acceptToken(token, persist)) return Promise.resolve(null);
    cancelSignIn();
    let resolve;
    const accepted = new Promise(done => { resolve = done; });
    const own = { current: captureCredential(), login: login.trim().toLowerCase(), resolve, accepted: null };
    acceptedSignIn = own;
    const operation = attempt.operation("recovery");
    const pending = attempt.dispatch(operation, { kind: "accepted-sign-in", accepted })
      .then(handle => handle.value).finally(() => attempt.release(operation));
    void refresh();
    return pending;
  }
  function authorityChanged(error, originating = capture()) {
    if (!originating()) return Promise.resolve(false);
    const optionalRefusal = (error?.response?.status ?? error?.status) === 403;
    const handoff = activeHandoff();
    // Only a refusal that leaves reader authority intact may join a recheck.
    if (optionalRefusal && !handoff && authorityRead?.current()) return authorityRead.pending;
    retainUnsavedWork();
    if (!originating()) return Promise.resolve(false);
    if (!optionalRefusal && !retire({ preserveSignIn: !error, withdraw: true })) return Promise.resolve(false);
    if (deferAuthorityCheck(handoff)) return Promise.resolve(false);
    const read = { current: capture() };
    authorityRead = read;
    read.pending = refresh().finally(() => { if (authorityRead === read) authorityRead = null; });
    return read.pending;
  }
  function beginCredentialHandoff() {
    const handoff = activeHandoff() ?? { current: captureCredential(), count: 0, deferred: false };
    credentialHandoff = handoff; handoff.count++;
    let ended = false;
    return ({ authorityRefused = false } = {}) => {
      if (ended) return; ended = true;
      if (authorityRefused) deferAuthorityCheck(handoff);
      if (--handoff.count || credentialHandoff !== handoff) return;
      credentialHandoff = null;
      if (handoff.deferred && handoff.current()) void authorityChanged();
    };
  }
  function logout() {
    if (unavailable()) return Promise.resolve(false);
    if (transitionPending?.current()) return transitionPending.pending;
    // Asked of the signed-in user, who may take a while to answer. A session
    // refresh in the meantime changes nothing about it; another sign-in does.
    const current = captureCredential(), owner = attempt, operation = owner.operation("retained", current);
    const transition = { current };
    transitionPending = transition;
    transition.pending = Promise.resolve().then(async () => {
      try {
        const decision = await owner.dispatch(operation, "logout");
        if (decision.value !== "proceed" || !current() || !retire({ withdraw: true })) return false;
        const clearing = context.advanceCredential();
        const signedOut = transition.current = () => clearing() && !tokens.getStoredToken();
        tokens.clearStoredToken();
        if (signedOut()) loggedOut(captureCredential());
        const delivery = { target: { name: "login" } };
        if (!owner.deliver(operation, "navigate", delivery, signedOut)) return false;
        // Guest adoption changes the projection and can invalidate the router's
        // already-admitted departure. Let the route commit first; its result
        // neither waits for the guest request nor hands it new credentials.
        try { await delivery.navigation; }
        catch (error) { failed(error); throw error; }
        finally { if (signedOut()) void refresh().catch(error => { if (signedOut()) failed(error); }); }
        return true;
      } finally { await owner.release(operation); }
    }).finally(() => { if (transitionPending === transition) transitionPending = null; });
    return transition.pending;
  }
  function reload() { if (reloadRequired.value) reloadPage(); }
  return Object.freeze({ state: readonly(reactive({ ready, valid, reloadRequired })), key, capture, captureCredential,
    load, routeStatus, refresh, refreshLive: () => key() == null ? Promise.resolve(false) : refresh(), adopt, invalidate: () => !unavailable() && retire({ withdraw: true }), beforeSignIn, acceptToken, signIn, logout, transport: io, tokens,
    authorityChanged, beginCredentialHandoff, captureVault, latestVault,
    requestReauthentication, captureReauthentication,
    isDisposed: () => context.disposed,
    hasWork: () => attempt.hasWork(), settle: () => attempt.settle(),
    snapshot: () => config(),
    retainLoginProof(proof, accepted) {
      if (!context.disposed && key() != null && (!accepted || accepted.current())) loginProof = { proof: { username: proof.username, password: proof.password }, current: capture() };
    },
    consumeLoginProof() {
      const proof = loginProof; loginProof = null;
      return proof?.current() ? proof.proof : null;
    },
    dispose() { if (!context.disposed) { stopSharedSignIn?.(); context.dispose(); startup?.resolve(false); startup = null; recoveryDialog.close(); retire({ closing: true }); } return attempt.dispose(); },
  });
}
