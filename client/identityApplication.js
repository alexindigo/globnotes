// SPDX-License-Identifier: LGPL-3.0-only
import { computed, reactive, readonly, ref, shallowRef, watch } from "vue";
import { createIdentityAppSession } from "./appSession.js";
import { createAppShell } from "./appShell.js";
import { createIdentitySetupFormState } from "./setupFormState.js";
import { createIdentitySettingsControllers, createIdentityAccountPage } from "./identitySettings.js";
import { createIdentityNoteIndex } from "./noteIndex.js";
import { createIdentityPluginRuntime } from "./pluginRuntime.js";
import { createVaultChanges } from "./vaultChanges.js";
import { createOwnershipScope } from "../shared/ownership.js";
import { hasUnsavedWork, resolveParticipants, resolveParticipantSettlement } from "./sessionActions.js";
import { getToastOptions } from "./helpers.js";
import { setDocTitleBase } from "./title.js";
import { connectionLifetime } from "./connectionLifetime.js";
import { createIdentityLoginState } from "./loginFlow.js";
import { matchReauthentication } from "./reauthentication.js";
import { canCreateNote } from "./noteCreation.js";
import { createVaultState } from "./vaultState.js";
import { createVaultCreationState } from "./vaultCreationState.js";
import { bindVaultTransport } from "./api.js";
import { appRelativePath, basenameOf, bindVaultPaths, notePath, vaultPageTarget } from "./notePath.js";
import { bindVaultPreferences } from "./vaultPreferenceScope.js";
import { settingsVaultScopePresentation, showVaultLanding, vaultPickerPresentation, vaultSwitcherPresentation, visibleVaultEntries } from "./vaultPickerState.js";
import { navigationCommitted } from "./routeCommitChecks.js";
import { createPageRetry } from "./pageRetry.js";
import { refusedText } from "./pageTexts.js";
import { PAGE_CODE_LOST } from "./readRetry.js";

export const IDENTITY_APPLICATION = Symbol("identity application");

/** Injection seam for I14c. Constructing this factory installs no global
 * transport, route or active application. All workflows stay in plain modules. */
export function createIdentityApplication({ config, setConfig, tokens, transport, store,
  navigate, navigateVault, toast, loaded = () => {}, failed = () => {}, outage = () => {}, currentRoute = () => null,
  startAddress = () => currentRoute()?.fullPath ?? "/", pageLifetime = connectionLifetime, reauthenticate, resolve = resolveParticipants, settle = resolve === resolveParticipants ? resolveParticipantSettlement : resolve, applyBrand,
  index: indexAdapters, runtime: runtimeAdapters, changes: changesAdapters,
  setup: setupAdapters, account, access, confirmDeparture, setSettingsVisible = () => {}, openSettings = () => {}, vaults: vaultAdapters } = {}) {
  const custody = createOwnershipScope(), signInVisible = ref(false);
  let index, runtime, changes, vaults, closing, startup;
  const shell = createAppShell({ loaded, hasUnsavedWork,
    failed(state) { setDocTitleBase(); failed(state); } });
  const pageRetry = createPageRetry({ startAddress, lifetime: pageLifetime, gaveUp: () => shell.unavailable(),
    // A failed navigation reports itself (pageCheckFailed).
    async open(address) { try { await navigate(address); } catch { /* reported */ } } });
  custody.defer(pageRetry.dispose);
  /** A page can't be opened. Answers whether the full-page message shows; then
   * it is opened again if that can help. */
  const pageUnavailable = (error, to) => shell.unavailable(() => pageRetry.refused(error, to?.fullPath));
  function pageOpened() { pageRetry.opened(); shell.opened(); }
  const session = createIdentityAppSession({ config, setConfig, tokens, transport, navigate, outage, currentRoute,
    failed: error => pageUnavailable(error), loggedOut: shell.loggedOut,
    resolve, applyBrand, retainedWork: hasUnsavedWork, reauthenticate,
    ...(vaultAdapters && { captureVault: () => captureVault(), latestVault: () => vaults.latestTarget() }),
    ...(vaultAdapters && { readConfig: readVaultConfig }),
    startRuntime: key => { void runtime.start(key); }, stopRuntime: () => runtime?.stop(),
    setChangesSession: key => changes?.setSession(key), setBrowseSession: key => index?.setSession(key),
    refreshNotes: () => { void index.refresh(); }, recover: task => changes.revalidate(task) });
  custody.defer(async () => { (await session.dispose()).throwIfFailed(); });
  const hasLiveConfig = computed(() => session.key() != null);
  const io = session.transport;
  const prefix = vaultAdapters?.prefix ?? "";
  if (vaultAdapters) {
    vaults = createVaultState({ ...vaultAdapters, io, captureCredential: session.captureCredential, resolve,
      liveProjection: () => session.key() == null ? null : session.snapshot(),
      acceptProjection(projection) {
        const accepted = session.adopt(projection);
        if (accepted) pageOpened();
        return accepted;
      } });
    custody.defer(() => vaults.dispose());
  }
  const captureVault = () => {
    const scope = vaults?.transportScope();
    return scope?.target ? io.bindVault(scope.target, scope.current) : null;
  };
  const vaultIO = () => vaults ? captureVault() : io;
  const vaultCreationVisible = ref(false), vaultCreationController = shallowRef(null);
  const canCreateVault = computed(() => Boolean(vaults && session.state.ready && !config()?.setupRequired &&
    !config()?.principal?.passwordChangeRequired && vaults.snapshot().canCreateVault));
  const pickerPrincipal = computed(() => {
    const principal = config()?.principal;
    return hasLiveConfig.value && !principal?.passwordChangeRequired ? principal : null;
  });
  const noteShell = computed(() => hasLiveConfig.value && config().capabilities?.canRead === true &&
    (!vaults || Boolean(vaults.snapshot().selected)) && !["account", "login", "setup"].includes(currentRoute()?.name));
  const visibleVaults = computed(() => {
    const principal = pickerPrincipal.value;
    return principal ? visibleVaultEntries(vaults?.snapshot(), principal.kind === "account") : [];
  });
  const vaultPicker = computed(() => vaultPickerPresentation({
    layout: vaults?.snapshot().layout, vaults: visibleVaults.value, canCreateVault: canCreateVault.value,
  }, pickerPrincipal.value));
  const vaultSwitcher = computed(() => {
    const registry = vaults?.snapshot();
    return vaultSwitcherPresentation(registry, registry?.selected?.id, {
      signedIn: pickerPrincipal.value?.kind === "account", canCreateVault: canCreateVault.value,
    });
  });
  const settingsVaultScope = computed(() => {
    const currentVaultId = config()?.vaultId;
    return settingsVaultScopePresentation(vaults?.snapshot(), currentVaultId);
  });
  const retiringCreations = new Set();
  let creationCredential;

  function retireVaultCreation() {
    const controller = vaultCreationController.value;
    vaultCreationVisible.value = false;
    vaultCreationController.value = null;
    creationCredential = null;
    const pending = controller?.dispose();
    if (pending) {
      retiringCreations.add(pending);
      const release = () => retiringCreations.delete(pending);
      pending.then(release, release);
    }
  }
  const stopCreationWatch = watch([session.key, () => vaultCreationController.value && creationCredential()],
    ([, current]) => { if (current === false) retireVaultCreation(); }, { flush: "sync" });
  custody.defer(() => Promise.allSettled(retiringCreations));
  custody.defer(stopCreationWatch);

  function captureRoute() {
    const captured = currentRoute();
    return { href: `${prefix}${captured?.fullPath || "/"}`, current: () => currentRoute() === captured };
  }
  async function openVaultDestination(href, options) {
    if (!await navigateVault(appRelativePath(href, prefix), options)) return false;
    return vaults.latestTarget()?.id === options.vaultId;
  }
  function closeVaultCreation() {
    if (vaultCreationController.value && !vaultCreationController.value.snapshot().canLeave) return false;
    retireVaultCreation();
    return true;
  }
  function openVaultCreation() {
    if (!canCreateVault.value || session.isDisposed()) return false;
    if (!vaultCreationController.value) {
      creationCredential = session.captureCredential();
      const controller = createVaultCreationState({
        postVault: (payload, options) => io.postVault(payload, options), vaults, prefix,
        captureCredential: session.captureCredential, captureRoute, navigate: openVaultDestination,
      });
      controller.subscribe(state => {
        if (state.phase !== "opened" || !state.canLeave || vaultCreationController.value !== controller) return;
        setSettingsVisible(false);
        closeVaultCreation();
      });
      vaultCreationController.value = controller;
    }
    vaultCreationVisible.value = true;
    return true;
  }
  const vaultHome = vault => notePath("", { ...vault, layout: vaults.snapshot().layout });
  function switchVault(vault) {
    return navigate(vaultHome(vault));
  }
  /** Settings asks this before it asks about its own edits: nobody decides
   * about them for a vault that can't open now. Without edits it is the
   * route's own question. */
  async function vaultOpens(vault) {
    const error = hasUnsavedWork() && await vaults.checkError(`${prefix}${vaultHome(vault)}`);
    if (error) pageCheckFailed(error);
    return !error;
  }
  async function switchVaultForSettings(vault, pageId) {
    const credential = session.captureCredential();
    const scope = settingsVaultScope.value;
    if (!scope.menu?.items.find(item => item.id === vault.id && item.name === vault.name && !item.active)) return false;
    if (!navigationCommitted(await switchVault(vault)) || !credential() ||
      vaults.latestTarget()?.id !== vault.id || config()?.capabilities?.canManageVault !== true) return false;
    await openSettings(pageId);
    return true;
  }
  function openVaultPicker() {
    return navigate({ path: "/", query: { choose: "1" } });
  }
  /** What this page may do now. Only an answer of the server can change that.
   * Without one this throws, and the session's recovery asks again. */
  async function readVaultConfig(io, options) {
    const renewList = async () => { if (!await vaults.refresh(options)) throw new Error("The vault list gave no answer."); };
    const retained = vaults.retainedTarget();
    const current = session.captureCredential(), status = await io.getStatus(options);
    if (!current() || !retained || status.setupRequired || status.principal?.passwordChangeRequired) return status;
    // Renew the registry view before releasing held work under the new login.
    // A committed save may need to publish its canonical URL before navigation.
    const layout = vaults.snapshot().layout;
    if (!layout || layout.mode !== status.layout?.mode || layout.revision !== status.layout?.revision) await renewList();
    if (!current()) return status;
    const target = vaults.latestTarget();
    if (target?.id !== retained.id) return status;
    try {
      const fresh = await io.bindVault(target, current, { candidate: true }).getConfig(options);
      if (!fresh?.capabilities) throw new TypeError("Invalid identity projection.");
      return fresh.vaultId === target.id ? fresh : status;
    } catch (error) {
      const code = error.response?.status ?? error.status;
      if (code === 404) return status;
      // A 503 also comes from a proxy or a server that stops. Only the list says
      // whether this vault can't be opened.
      if (code === 503) {
        await renewList();
        if (vaults.latestTarget()?.id !== retained.id) return status;
      }
      throw error;
    }
  }
  function noteNameAt(path) {
    const route = vaults?.locate(`${prefix}${path}`);
    return route?.kind === "note" ? basenameOf(route.path).replace(/\.md$/i, "") : null;
  }
  /** The check of a page got no usable answer, or its code is missing, so it
   * can't be opened. */
  function pageCheckFailed(error, to) {
    if (pageUnavailable(error, to)) return;
    const text = refusedText({ note: to ? noteNameAt(to.fullPath) : null, codeLost: error?.code === PAGE_CODE_LOST });
    toast.add(getToastOptions(text, undefined, "error"));
  }
  async function loadCurrentRoute() {
    const accepted = await session.load();
    if (!accepted || session.isDisposed()) return false;
    const route = currentRoute();
    if (vaults && route?.name && !route.meta?.vaultRoute && route.fullPath) {
      const admission = await vaults.prepare(`${vaultAdapters.prefix ?? ""}${route.fullPath}`, { departureSettled: true });
      if (admission?.checkFailed) pageCheckFailed(admission.error, route);
      else if (currentRoute() === route) admission?.commit?.();
    }
    if (!session.isDisposed() && session.state.ready) {
      if (vaults) shell.mounted(); else pageOpened();
    }
    return !session.isDisposed();
  }
  index = createIdentityNoteIndex({ ...indexAdapters, store, sessionKey: session.key,
    canRead: () => session.key() != null && config().capabilities?.canRead === true, read: () => vaultIO().read("note-index") });
  custody.defer(async () => { (await index.dispose()).throwIfFailed(); });
  runtime = createIdentityPluginRuntime({ lifetime: connectionLifetime, ...runtimeAdapters, sessionKey: session.key,
    readCatalog: () => vaultIO().read("plugin-host"), openEvents: options => vaultIO().openPluginHostEvents(options),
    ...(vaults && { captureVault }) });
  custody.defer(runtime.stop);
  changes = createVaultChanges({ lifetime: connectionLifetime, ...changesAdapters, sessionKey: session.key,
    open: options => vaultIO().openVaultChanges(options) });
  custody.defer(async () => { const report = await changes.dispose(); if (report.errors.length) throw new AggregateError(report.errors, "Vault changes cleanup failed"); });
  const setup = createIdentitySetupFormState({ ...setupAdapters,
    beforeCommit: async () => await resolve("finishing setup") === "proceed",
    captureHandoff({ username, everybody, vaultTarget }) {
      const route = currentRoute();
      const redirect = route?.name === "setup" ? route.query?.redirect : null;
      return Object.freeze({ username, everybody,
        redirect: vaultTarget && typeof redirect === "string" && /^\/(?![\\/])/.test(redirect) ? redirect : null,
        current: () => currentRoute() === route });
    },
    completed: async (result, { username, everybody, redirect, current }) => {
      const accepted = await session.signIn(result.access_token, { login: username });
      if (!accepted?.current() || !current()) return;
      const failure = await navigate(redirect ?? { name: "home" });
      if (!failure && accepted.current()) {
        const access = { edit: "Everybody else can view and edit this vault.", view: "Everybody else can view this vault.", none: "Everybody else has no access to this vault." };
        const detail = everybody ? ` ${access[everybody]}` : "";
        toast.add(getToastOptions(`Signed in as ${accepted.principal.login}.${detail}`, "Setup finished", "success"));
      }
    },
    signIn: async (message, { redirect, current }) => {
      if (!current()) return;
      const failure = await navigate({ name: "login", ...(redirect ? { query: { redirect } } : {}) });
      if (!failure) toast.add(getToastOptions(message, "Sign in", "info"));
    },
  });
  custody.defer(async () => { (await setup.dispose()).throwIfFailed(); });
  return Object.freeze({ session, setup, index, runtime, changes, vaults, captureVault,
    pages: Object.freeze({ checkFailed: pageCheckFailed, started: pageRetry.started, ended: pageRetry.ended }),
    bindVaultTransport() {
      custody.assertCurrent();
      if (!vaults) throw new Error("No vault state was provided.");
      custody.defer(bindVaultPreferences(vaultAdapters.prefix ?? "", () => session.key() == null ? null : config()));
      custody.defer(bindVaultPaths(() => vaults.transportScope()?.target));
      return custody.defer(bindVaultTransport(captureVault));
    },
    state: readonly(reactive({ configReady: computed(() => session.state.ready), hasLiveConfig, signInVisible,
       canCreateVault, vaultCreationVisible, vaultCreation: vaultCreationController, noteShell, visibleVaults, vaultPicker, vaultSwitcher, settingsVaultScope,
      showVaultLanding: computed(() => showVaultLanding(currentRoute(), noteShell.value, pickerPrincipal.value)) })),
    openVaultCreation, closeVaultCreation, switchVault, vaultOpens, switchVaultForSettings, openVaultPicker,
    createLogin({ redirect, authenticated, isCurrent }) {
      const recovery = matchReauthentication(authenticated, isCurrent);
      async function canReadLanding(path) {
        if (session.snapshot().capabilities.canRead) return true;
        if (!vaults || !await vaults.refresh()) return false;
        const landing = vaults.locate(`${prefix}${path || "/"}`);
        return landing.kind === "picker" || !!landing.target;
      }
      return createIdentityLoginState({ session, navigate, redirect, authenticated, isCurrent, recovery, toast, canReadLanding });
    },
    createSettings() {
      custody.assertCurrent();
      const controllers = createIdentitySettingsControllers({ session, config, navigate, toast, account, access, confirmDeparture, resolve: settle });
      custody.defer(async () => { (await controllers.dispose()).throwIfFailed(); }); return controllers;
    },
    createAccountPage() {
      custody.assertCurrent();
      const controller = createIdentityAccountPage({ session, navigate, toast, account });
      custody.defer(async () => { (await controller.dispose()).throwIfFailed(); }); return controller;
    },
    // Reader/editor discovery never reads the old Admin manifest endpoint.
    async readerPlugins() {
      if (session.key() == null || !config().capabilities?.canRead) return [];
      const current = session.capture();
      try {
        const catalog = await vaultIO().read("plugin-host");
        return current() ? catalog.plugins.filter(plugin => plugin.enabled).map(({ id, name, version, client }) => ({ id, name, version, client })) : [];
      } catch (error) { if (current()) throw error; return []; }
    },
    openSignIn() { signInVisible.value = true; }, closeSignIn() { signInVisible.value = false; },
    routeChanged(name) { if (["login", "account"].includes(name)) { signInVisible.value = false; setSettingsVisible(false); } },
    load() { return startup ??= loadCurrentRoute(); },
    newNote() { if (session.state.valid && canCreateNote(config())) return navigate(vaultPageTarget({ name: "new" }, vaults?.retainedTarget())); },
    refreshConfig: session.refreshLive, logoutFromSettings: session.logout,
    dispose() {
      if (closing) return closing;
      retireVaultCreation();
      closing = Promise.resolve().then(() => custody.releaseAll());
      custody.retire(); void session.dispose(); return closing;
    },
  });
}
