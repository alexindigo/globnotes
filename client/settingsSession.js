// SPDX-License-Identifier: LGPL-3.0-only
import { isDeploymentSource } from "./configurationProvenance.js";
import { computed, reactive, readonly, ref, watch } from "vue";
import {
  getConfig, postBrand, getTree, putPluginEnabled, putPluginPolicy,
  getPluginPermissions, putPluginPermissions, getPluginPermissionRequests,
  decidePluginPermissionRequest,
} from "./api.js";
import { createCoreSettingsAdapters } from "./coreSettingsAdapters.js";
import { createPluginInventoryController } from "./pluginInventoryController.js";
import { createPluginSourcesController } from "./pluginSourcesController.js";
import { browseSections, pluginGroups, sourceRow, sourcesSummary, stepAtRow, waitingRow } from "./pluginSourceRows.js";
import { lostText } from "./pluginSourceText.js";
import { reviewView } from "./pluginReviewText.js";
import { createPluginPermissionController, permissionAttentionId } from "./pluginPermissionController.js";
import { permissionScopeKey } from "./pluginScopes.js";
import {
  pluginCatalog, refreshPluginRuntimeCatalog, capturePluginCatalogOwnership,
  acknowledgePluginPolicy,
} from "./pluginRuntime.js";
import { registerSessionParticipant } from "./sessionActions.js";
import { createSettingsPageState } from "./settingsPageState.js";
import { admitsSettingsPage, commitPluginPage, findPage, isPluginSettingsPage, readPluginPage, settingsPages, settingsNavigation } from "./settingsRegistry.js";
import { identityOwnerKey, identitySessionKey } from "./appSessionPolicy.js";
import { formatVersion } from "../shared/version.ts";
import { attention } from './attention.js';
import { createDriverSettings } from './driverSettingsController.js';
import { createOperationOwner } from "./operationOwner.js";
import { bindContext } from "./sessionContext.js";
import { createOwnerControllers } from "./ownerControllers.js";
import { blocked, canLeave, createSettingsDepartures, KEPT, PROCEED, SETTLE } from "./settingsDeparture.js";

const brandingPage = Object.freeze({ id: "core:branding", label: "Branding" });

const defaultRegistry = {
  find: findPage,
  read: page => isPluginSettingsPage(page) ? readPluginPage(page.owner, page.pageId) : Promise.resolve({ values: {}, revision: 0 }),
  commit: (page, values, revision, sourceKey) => commitPluginPage(page.owner, page.pageId, values, revision, sourceKey),
};

/** Retained Settings workflow. The view supplies visibility/focus and app outputs;
 * this owner composes controllers, decisions, handoffs and host path reads. */
export function createSettingsSession({
  config, applyBrand, writable, isVisible, setVisible, focus,
  canCreateVault = () => false, onCreateVault = () => {},
  showVaultScope = () => false, onSelectVault = () => {}, vaultOpens = async () => true,
  permissionController,
  catalog = pluginCatalog, pages = settingsPages, registry = defaultRegistry,
  refreshCatalog: refreshRuntimeCatalog = refreshPluginRuntimeCatalog,
  readPaths = getTree, clock = globalThis, attentionRegistry = attention,
  registerParticipant = registerSessionParticipant,
  createCore = createCoreSettingsAdapters, createPages = createSettingsPageState,
   createInventory = createPluginInventoryController, createPermissions = createPluginPermissionController,
   createSources = createPluginSourcesController, createDrivers = createDriverSettings, identityControllers = null,
}) {
  const sessionKey = identityControllers?.sessionKey ?? (() => identitySessionKey(config()));
  const brandVault = () => config()?.vaultId ?? (identityControllers ? null : "settings");
  const captureBrand = () => bindContext(identityControllers?.captureSession?.() ?? (() => true), brandVault, sessionKey);
  const canManageVault = () => config()?.capabilities?.canManageVault === true;
  const admitsPage = page => admitsSettingsPage(page, config()?.capabilities) || page?.id === "core:access" &&
    (identityControllers?.access?.presentation.canCheckCreation || identityControllers?.access?.presentation.checkingCreation);
  const core = createCore({ getBrand: () => config().brand, writable,
    readable: () => config()?.capabilities?.canRead ?? writable(), writeBrand: postBrand,
    readBrand: async () => (await getConfig()).brand, applyBrand, sessionKey,
    getVault: brandVault });
  const brandingSnapshot = computed(() => core.brandSnapshot()), keybindingSnapshot = computed(() => core.keybindings());
  const appearanceSnapshot = computed(() => core.appearance());
  const stopPathSession = watch(sessionKey, () => closePathChoice(), { flush: 'sync' });
  const attentionItems = attentionRegistry.items;
  const versionLabel = computed(() => formatVersion({ version: config()?.version, revision: config()?.revision }));
  const appearanceId = "core:appearance", selectedPageId = ref(appearanceId);
  const expandedPluginId = ref(null), capturedPlugins=new Map();
  const ownsPermissions = !permissionController;
  const permissionContext = () => {
    const key = sessionKey(), active = key != null && canManageVault();
    return [key, { owner: identityOwnerKey(config()), active, canWrite: active && writable() }];
  };
  const permissions = permissionController ?? createPermissions({ readView: getPluginPermissions, writeView: putPluginPermissions,
    readPending: getPluginPermissionRequests, decideRequest: decidePluginPermissionRequest, changed: refreshCatalog });
  if (ownsPermissions) permissions.setSession(...permissionContext());
  const riskVisible = ref(false), riskTitle = ref(""), riskMessage = ref("");
  const riskConfirmText = ref(""), riskConfirmStyle = ref("cta");
  const pathChoice = ref(null), pathEntries = ref([]), pathChoiceError = ref(""), pathLoading = ref(false);
  const pathChoiceView = computed(() => {
    const choice=pathChoice.value;if(!choice)return null;
    const snapshot=pageState.snapshot(choice.id);
    return {...choice,canSelect:!pathLoading.value && !pathChoiceError.value && writable() && snapshot.available && !snapshot.changedDescriptor};
  });
  const pathCrumbs = computed(() => [{label:'Vault',path:''}, ...(pathChoice.value?.root.split('/').filter(Boolean).map((label,index,parts)=>({label,path:parts.slice(0,index+1).join('/')})) ?? [])]);
  let pathTicket = 0, riskResolve = null;
  let pathOwner;
  const pathChannel = deliver => ({ prepare(value) {
    const captured = { ...value };
    if (captured.session !== sessionKey() || captured.ticket !== pathTicket || captured.choice !== pathChoice.value || !writable()) void pathOwner.release(captured.operation);
    return { value: captured };
  }, deliver });
  pathOwner = createOperationOwner({ owner: Object.freeze({}), dispatch: root => readPaths(root),
    channels: {
      choices: pathChannel(value => { value.choice.root = value.root; pathEntries.value = value.entries; }),
      failed: pathChannel(value => { pathChoiceError.value = value.message; }),
    },
  });
  const departureVisible = ref(false), departureMessage = ref(""), departureCanSave = ref(false), departureConfirmText = ref('Save');
  let departureRequest = null, departureResolve = null;

  function askDeparture({ reason, pages, canSave }) {
    if (departureRequest) return departureRequest;
    departureCanSave.value = canSave;
    departureConfirmText.value = pages.some(page => page.uncertain || page.status === 'error') || core.brandSnapshot().canRetry || inventories.current.snapshot().unknown ? 'Retry' : 'Save';
    departureMessage.value = `Unsaved changes on ${pages.map(page => page.page.label).join(", ")}. Save your changes before ${reason}, or keep editing. Invalid or unavailable drafts must be kept or explicitly discarded.`;
    departureVisible.value = true;
    departureRequest = new Promise(resolve => { departureResolve = resolve; }).finally(() => { departureRequest = null; });
    return departureRequest;
  }
  function decideDeparture(decision) {
    departureVisible.value = false;
    departureResolve?.(decision);
    departureResolve = null;
  }
  const pageState = createPages({ registry, confirm: askDeparture, getSession: sessionKey,
    getRecoveryScope: () => canManageVault() && config().accountId && config().vaultId ? identityOwnerKey(config()) : null,
    isGuest: () => sessionKey() == null || config().principal?.kind === "guest",
    captureSession: identityControllers?.captureSession,
    captureCredential: identityControllers?.captureCredential,
    canRead: page => !isPluginSettingsPage(page) || sessionKey() != null && canManageVault(), canWrite: writable });
  // Sync, plugin switches and plugin versions stay with their account and vault.
  const ownerKey = () => identityOwnerKey(config());
  const sessionOf = isCurrent => () => isCurrent() ? sessionKey() : null;
  const inventories = createOwnerControllers({ ownerKey, create: isCurrent => createInventory({
    getCatalog: () => catalog.value,
    getSession: sessionOf(isCurrent),
    writable,
    captureOwner: capturePluginCatalogOwnership, acknowledge: acknowledgePluginPolicy,
    writeEnabled: putPluginEnabled, writePolicy: putPluginPolicy, refreshCatalog,
    prepareDisable: async id => canLeave(await pageState.resolveDeparture(pageState.pageIds().filter(pageId => pageState.snapshot(pageId).page.owner === id), "disabling plugin")) && canLeave(await resolvePermissionDeparture([id], "disabling plugin")),
    confirm: request=>askDeparture({...request,pages:request.pages.map(page=>({...page,page:{...page.page,label:'Plugins'}}))}),
  }) });
  const inventorySnapshot = computed(() => inventories.current.snapshot());
  const sources = createOwnerControllers({ ownerKey, create: isCurrent => createSources({
    getCatalog: () => isCurrent() ? catalog.value : null, getSession: sessionOf(isCurrent), writable,
    captureOwner: capturePluginCatalogOwnership, acknowledge: acknowledgePluginPolicy, refreshCatalog, clock,
  }) });
  const sourcesSnapshot = computed(() => sources.current.snapshot());
  const syncs = createOwnerControllers({ ownerKey, create: isCurrent => createDrivers({ writable, getSession:sessionOf(isCurrent), confirm:askDeparture,
    confirmRemove:label => askRisk(`Remove ${label}?`, `Files in this vault and on ${label} stay as they are.`, 'Remove', 'danger') }) });
  const driverSnapshot = computed(() => syncs.current.state);
  let handoffReason = "session handoff";
  const participant = {
    hasUnsavedChanges: () => !!identityControllers?.hasWork() || syncs.current.hasWork() || inventories.current.hasWork() || sources.current.hasWork() || pageState.hasWork() || permissions.hasWork() || core.hasWork(),
    settlePending: action => handOff(action, SETTLE),
    requestDecision: reason => {
      handoffReason = reason;
      const pages = pageState.pageIds().map(id => pageState.snapshot(id)).filter(page => (page.dirty || page.pending) && !(page.left && page.uncertain));
      const permissionPages = permissions.departureIds().map(id => ({ page: { label: `Permissions for ${pluginName(id)}` }, canSave: !!permissions.snapshot(id).draft }));
      const corePages = core.hasWork() ? [{ page: { label: 'Branding' }, canSave: writable() }] : [];
      const inventoryPages = inventories.current.hasWork() ? [{ page: { label: 'Plugins' }, canSave: inventories.current.snapshot().canRetry }] : [];
      const all = [...pages, ...permissionPages, ...corePages, ...inventoryPages, ...(syncs.current.hasWork() ? syncs.current.departurePages() : []), ...(identityControllers?.departurePages() ?? [])];
      return askDeparture({ reason, pages: all, canSave: all.every(page => page.canSave) });
    },
    save: () => handOff(handoffReason, "save"),
    discard: () => handOff(handoffReason, "discard"),
  };
  // Each controller's departure, with the check its page offers. A decision
  // the user already made for all of them is passed on instead of asked again.
  const departureStep = (resolve, check, leaveUnconfirmed) => ({ resolve, check, leaveUnconfirmed });
  const pageStep = (ids, ...decision) => departureStep(reason => pageState.resolveDeparture(ids(), reason, ...decision), page => pageState.checkUnconfirmed(page.id), page => pageState.leaveUnconfirmed(page.id));
  const permissionStep = (ids, ...decision) => departureStep(reason => resolvePermissionDeparture(ids(), reason, ...decision), page => permissions.review(page.plugin), page => permissions.leaveUnconfirmed(page.plugin));
  function departureSteps(pageIds, permissionIds, ...decision) {
    return [
      ...(identityControllers ? [departureStep(reason => identityControllers.resolveDeparture(reason, ...decision), () => identityControllers.check())] : []),
      departureStep(reason => syncs.current.resolveDeparture(reason, ...decision), () => syncs.current.review(), () => syncs.current.leaveUnconfirmed()),
      departureStep(reason => inventories.current.resolveDeparture(reason, ...decision), () => inventories.current.review(), () => inventories.current.leaveUnconfirmed()),
      departureStep(() => sources.current.resolveDeparture(), () => sources.current.check(), () => sources.current.leaveUnconfirmed()),
      pageStep(pageIds, ...decision),
      permissionStep(permissionIds, ...decision),
      departureStep(reason => resolveCoreDeparture(reason, ...decision), () => core.reviewBrand(), () => core.leaveUnconfirmed()),
    ];
  }
  const everyStep = (...decision) => departureSteps(() => pageState.pageIds(), () => permissions.departureIds(), ...decision);
  /** Logout and every other handoff: the caller waits until the notice, if one
   * is needed, has been answered, and is never refused without it. Leaving a
   * page unconfirmed sends nothing, so it ends an earlier Save for all pages:
   * the others are asked about again. */
  function handOff(reason, decision) {
    let choice = decision;
    return departures.settle({ reason, handoff: true, steps: () => everyStep(choice),
      leftUnconfirmed() { if (choice === "save") choice = undefined; } });
  }
  const disposeParticipant = registerParticipant("settings", participant);
  // Current registry order plus captured recovery definitions, normalized once
  // for both navigation consumers. Retained descriptors replace the same ID in
  // place; removed recovery IDs append without inventing new catalog plugins.
  const projectedPages = computed(() => {
    const retained = pageState.pageIds().map(id => pageState.snapshot(id))
      .filter(snapshot => snapshot.dirty || snapshot.pending || snapshot.uncertain || snapshot.changedDescriptor)
      .map(snapshot => snapshot.page);
    return [...new Map([...pages.value, ...retained].filter(admitsPage).map(page => [page.id, page])).values()];
  });
  const navigable = id => projectedPages.value.some(page => page.id === id);
  const currentPageId = computed(() => {
    const id = selectedPageId.value;
    if (navigable(id)) return id;
    return appearanceId;
  });
  const inventoryPages = computed(() => {
    const byOwner = Object.create(null);
    for (const page of projectedPages.value) {
      if (!isPluginSettingsPage(page)) continue;
      (byOwner[page.owner] ??= []).push(page);
    }
    return byOwner;
  });
  const groupedPages = computed(() => settingsNavigation(projectedPages.value, currentPageId.value, showVaultScope()));
  const currentSnapshot = computed(() => {
    const projected = pageState.snapshot(currentPageId.value, writable());
    return { ...(projected.page ? projected : pageState.snapshot("core:appearance", writable())), writable: writable() };
  });
  const currentPage = computed(() => currentSnapshot.value.page);
  const currentPageIsPlugin = computed(() => isPluginSettingsPage(currentPage.value));
  const catalogPlugins = computed(() => catalog.value?.plugins ?? []);
  const catalogPolicy = computed(() => catalog.value?.policy ?? null);
  const pluginPageHeader = computed(() => ({ title:currentPage.value?.plugin?.name ?? currentPage.value?.owner,
    description:[...new Set([currentPage.value?.plugin?.description,currentPage.value?.descriptor?.description].filter(Boolean))].join(' '), pages:inventoryPages.value[currentPage.value?.owner] ?? [] }));
  function pluginName(id) {return catalogPlugins.value.find(plugin=>plugin.id===id)?.name ?? capturedPlugins.get(id)?.name ?? permissions.snapshot(id)?.plugin?.name ?? 'Unavailable plugin';}
  function policyRecovery() {
    const state = inventorySnapshot.value;
    return state.intent ? { text:state.error || 'Your policy choice is retained.', pendingText:state.unknown ? 'Waiting for the server to confirm…' : state.busy ? 'Saving plugin policy…' : '',
      canReview:state.canReview, canRetry:state.canRetry, canDiscard:state.canDiscard } : null;
  }
  const pluginSources = computed(() => {
    const view = sourcesSummary(catalog.value, sourcesSnapshot.value);
    return view && { ...view, canRead:view.usable && writable() };
  });
  const canOfferVersions = computed(() => writable() && catalog.value?.storage === 'ready' && sourcesSnapshot.value.step.name !== 'unknown');
  const pluginBrowse = computed(() => sourcesSnapshot.value.browsing ? { restart:pluginSources.value?.restart ?? '',
    sections:browseSections({ ...sourcesSnapshot.value, catalog:catalog.value, canOffer:canOfferVersions.value, appVersion:config()?.version }) } : null);
  const policySwitchView = (type, { value, source, help }) => ({ help, value,
    canToggle:inventorySnapshot.value.canMutate && !isDeploymentSource(source),
    note:isDeploymentSource(source) ? 'Set by the server configuration' : !writable() ? 'Plugin changes are unavailable in this read-only session.' : '',
    recovery:inventorySnapshot.value.intent?.type === type ? policyRecovery() : null });
  const autoEnableView = computed(() => policySwitchView('auto-enable', { value:catalogPolicy.value?.effectiveAutoEnable ?? true, source:catalogPolicy.value?.autoEnableSource,
    help:pluginSources.value?.usable ? 'For plugins that come with globnotes or were placed on the server by hand. Plugins installed from a source stay off until you turn them on.' : '' }));
  /** Only sources bring updates. An open choice stays until it is resolved. */
  const autoUpdateView = computed(() => {
    const view = policySwitchView('auto-update', { value:catalogPolicy.value?.effectiveAutoUpdate ?? false, source:catalogPolicy.value?.autoUpdateSource,
      help:'When on, globnotes checks the sources of this vault\'s plugins once a day and installs newer versions. An update that wants more access waits for your review. When off, this vault checks only when you press a button.' });
    return pluginSources.value?.usable || view.recovery ? view : null;
  });
  const pluginRows = computed(() => {
    const plugins = new Map(catalogPlugins.value.map(plugin => [plugin.id, plugin]));
    // A removed owner with retained permission work must remain visible until
    // that work is explicitly resolved, just like retained plugin-page drafts.
    for (const id of permissions.recoveryIds()) if (!plugins.has(id)) {
      const captured = permissions.snapshot(id).plugin;
      plugins.set(id, { ...captured, id, name:captured?.name ?? id, enabled:false });
    }
    const intent=inventorySnapshot.value.intent;
    if(intent?.type==='enabled'&&!plugins.has(intent.id))plugins.set(intent.id,{...capturedPlugins.get(intent.id),id:intent.id,name:pluginName(intent.id),enabled:false});
    const canOffer = canOfferVersions.value, { lists } = sourcesSnapshot.value;
    const waiting = new Map((catalog.value?.notAccepted ?? []).map(item => [item.id, item]));
    for (const [id, item] of waiting) plugins.set(id, { ...plugins.get(id), ...item, enabled:false });
    return [...plugins.values()].map(plugin => {
    const source = waiting.has(plugin.id) ? waitingRow(plugin, { canOffer }) : sourceRow(plugin, catalog.value, { canOffer, lists });
    const items=attentionItems.value.filter(item=>item.kind==='plugin-access-request'&&item.owner===plugin.id);
    const projected=permissions.permissionView(plugin.id);
    const requests=projected.requests.flatMap(request=>{const item=items.find(item=>item.id===permissionAttentionId(plugin.id,request.id));return item?[{...request,open:item.open,reviewLabel:`Review request: ${request.label}`}]:[];});
    const permission = {...projected,requests}, hasServer = permissions.snapshot(plugin.id).hasServer;
    const attention = [];
    const count = items.length;
    if (count) attention.push({ key:'requests', text:`${count} access request${count === 1 ? '' : 's'}`, tone:'quiet' });
    if (source.failure) attention.push({ key:'failure', text:source.failure, tone:'danger' });
    if (plugin.blocking?.actions?.length) attention.push({ key:'blocking', text:`${plugin.blocking.active===false ? 'Can block when on' : 'Can block'}: ${plugin.blocking.actions.join(', ')}`, tone:'warning' });
    // What its row said about the version may not be true any more.
    const step = stepAtRow(plugin.id, sourcesSnapshot.value);
    return { id:plugin.id, name:plugin.name ?? plugin.id, enabled:plugin.enabled, runsInBrowser:!!plugin.runsInBrowser, syncDriver:!!plugin.driver, attention,
      canToggle:!!inventorySnapshot.value.canMutate && catalogPlugins.value.some(item => item.id === plugin.id),
      group:source.group, sourceLine:source.sourceLine, sourceNotes:source.notes, offer:step.unknown ? null : source.offer, ...step,
      toggleNote:waiting.has(plugin.id) || catalogPlugins.value.some(item => item.id === plugin.id) ? '' : 'Plugin unavailable. Your choices are retained.',
      hasServer, expanded:hasServer && expandedPluginId.value===plugin.id, openSettingsLabel:`Open ${plugin.name ?? plugin.id} settings`, pages:inventoryPages.value[plugin.id] ?? [], permission,
      recovery:inventorySnapshot.value.intent?.id === plugin.id ? policyRecovery() : null };
    });
  });

  const pluginRowGroups = computed(() => pluginGroups(pluginRows.value));
  /** What a version step says about a plugin that has no row any more. */
  const pluginStepNotice = computed(() => {
    if (!catalog.value) return null;
    const { step, notice } = sourcesSnapshot.value, rows = pluginBrowse.value?.sections.flatMap(section => section.rows) ?? pluginRows.value;
    if (step.name === 'unknown' && !rows.some(row => row.unknown)) return { unknown:{ text:lostText(step.target.name), checking:step.checking }, notice:null };
    return notice && !rows.some(row => row.notice) ? { unknown:null, notice:{ ...notice, text:`${notice.name}: ${notice.text}` } } : null;
  });
  const pluginReview = computed(() => {
    const { step } = sourcesSnapshot.value;
    return step.asked && step.name !== 'unknown' ? { ...reviewView(step.asked), id:step.target.id, note:step.note ?? null, ended:!!step.ended,
      sending:step.name === 'sending', rereading:step.name === 'opening' } : null;
  });

  const currentPageStatus = computed(() => {
    if (currentPage.value?.kind === 'plugin-page') return currentSnapshot.value.status === 'saving' ? 'Saving…' : '';
    if (currentPage.value?.kind === 'branding') return brandingSnapshot.value.busy ? brandingSnapshot.value.pendingText : '';
    if (currentPage.value?.kind === 'sync') return driverSnapshot.value.statusText;
    if (currentPage.value?.preference === 'keybindings') return keybindingSnapshot.value.message;
    if (currentPage.value?.kind === 'plugins') return [
      autoEnableView.value.recovery?.pendingText, autoUpdateView.value?.recovery?.pendingText,
      ...pluginRows.value.flatMap(row => [row.recovery?.pendingText, row.permission.pendingText ? `${row.name}: ${row.permission.pendingText}` : '']),
    ].filter(Boolean).join(' ');
    return '';
  });

  async function refreshCatalog() {
    return await refreshRuntimeCatalog({ joinLatest: true });
  }
  async function togglePlugin(plugin, enabled) {
    return await inventories.current.setEnabled(plugin.id, enabled, catalogPolicy.value);
  }
  const togglePluginRow = id => {
    const plugin = catalogPlugins.value.find(plugin => plugin.id === id);
    return plugin ? togglePlugin(plugin, !plugin.enabled) : false;
  };
  const toggleLineNumbers = () => core.saveViewLineNumbers(!core.viewLineNumbers.value);
  const toggleDebug = () => core.toggleDebug();
  async function toggleAutoEnable() {
    return await inventories.current.setAutoEnable(!catalogPolicy.value.effectiveAutoEnable, catalogPolicy.value);
  }
  async function toggleAutoUpdate() {
    return await inventories.current.setAutoUpdate(!catalogPolicy.value.effectiveAutoUpdate, catalogPolicy.value);
  }
  async function discardInventoryChoice() {
    const inventory = inventories.current;
    if (!inventory.snapshot().canDiscard) return false;
    if (!await askDiscard("Discard choice?", "Discard this retained plugin choice? This does not undo a committed request. Turning a plugin on again is a new request.", 'Discard choice')) return false;
    return inventory.discard();
  }
  const stopPages = watch([pages, sessionKey, canManageVault], () => pageState.reconcile());
  const stopCatalog = watch([catalog, writable, sessionKey, canManageVault], () => {
    for(const plugin of catalog.value?.plugins ?? [])capturedPlugins.set(plugin.id,{...plugin});
    if (ownsPermissions) permissions.setSession(...permissionContext());
    permissions.reconcile(catalog.value);
  }, { immediate: true });

  /** Open/focus stays idempotent; the component owns its actual DOM focus. */
  async function openSettings(page) {
    if (page?.startsWith('core:plugin-permissions:')) {
      if (!await managePlugin(page.slice('core:plugin-permissions:'.length))) return;
      page = undefined;
    }
    const selected = page && navigable(page);
    if (selected && !await selectPage(page)) return;
    if (!selected && ['access','account'].includes(currentPage.value?.kind)) {
      await identityControllers?.[currentPage.value.kind].load();
    }
    if (isVisible()) { focus(); return; }
    setVisible(true); reopenPage();
    if (currentPage.value?.kind === 'plugin-page') await pageState.load(currentPageId.value);
  }
  // Sync reads while it is on screen, whichever account and vault it is for.
  const stopSync = watch(() => isVisible() && currentPage.value?.kind === 'sync' ? syncs.current : null, sync => sync?.activate(), { flush: "sync" });
  const stopSources = watch(isVisible, visible => { if (!visible) sources.current.closed(); }, { flush: "sync" });
  const currentPageSteps = () => departureSteps(() => [currentPageId.value],
    () => currentPage.value?.kind === 'plugins' && expandedPluginId.value ? [expandedPluginId.value] : []);
  const departures = createSettingsDepartures({ currentPageId: () => isVisible() ? currentPageId.value : null, showPage: showBlockedPage });
  // The question about unsaved changes takes the notice's place.
  const departureNotice = computed(() => departureVisible.value ? null : departures.notice.value);
  function installPage(id) {
    core.stopCapture(); closePathChoice();
    if (id !== currentPageId.value) expandedPluginId.value = null;
    sources.current.closeBrowse();
    selectedPageId.value = id;
  }
  /** Seeing a page again takes back an earlier "Close anyway". */
  function reopenPage() {
    if (currentPage.value?.kind === 'branding') core.openBrand();
    if (currentPage.value?.kind === 'plugin-page') pageState.open(currentPageId.value);
    if (currentPage.value?.kind === 'sync') syncs.current.open();
    if (currentPage.value?.kind === 'plugins') {
      inventories.current.open(); sources.current.open();
      // A row that waits for its check opens, so its notice can be seen.
      const waiting = permissions.open().find(id => pluginRows.value.some(row => row.id === id && row.hasServer));
      if (waiting !== undefined && !expandedPluginId.value) { expandedPluginId.value = waiting; void permissions.load(waiting); }
    }
  }
  async function loadPage(id) {
    reopenPage();
    if (currentPage.value?.kind === 'branding') core.loadBrand();
    if (['access','account'].includes(currentPage.value?.kind)) {
      await identityControllers?.[currentPage.value.kind].load();
    }
    if (currentPage.value?.kind === 'plugin-page') await pageState.load(id);
  }
  async function selectPage(id) {
    if (!navigable(id)) return false;
    let loading;
    // The load starts in the turn that shows the page, before it can render.
    if (!await departures.leave({ reason: "changing pages", steps: () => id === currentPageId.value ? [] : currentPageSteps(),
      current: () => navigable(id), commit() { installPage(id); loading = loadPage(id); } })) return false;
    await loading;
    return true;
  }
  /** Go to the page a notice names. The page on screen keeps its own work. */
  async function showBlockedPage(page) {
    if (!navigable(page.id)) return false;
    installPage(page.id); setVisible(true);
    await loadPage(page.id);
    if (page.plugin && pluginRows.value.some(row => row.id === page.plugin && row.hasServer)) await changeExpansion(page.plugin);
    return true;
  }
  /** Close keeps pending/invalid drafts unless explicitly resolved. */
  function closeSettings(reason, { current, then = () => {} } = {}) {
    return departures.leave({ reason, current, steps: () => everyStep(), relevant: isVisible,
      commit() { core.stopCapture(); closePathChoice(); setVisible(false); then(); } });
  }
  function requestClose() { return closeSettings("closing Settings"); }

  let openingVaultCreation = false;
  async function requestCreateVault() {
    if (openingVaultCreation || !isVisible() || !canCreateVault()) return false;
    const current = identityControllers?.captureCredential?.() ?? (() => true);
    openingVaultCreation = true;
    try {
      return await closeSettings("creating a vault", { current: () => current() && isVisible() && canCreateVault(), then: onCreateVault });
    } finally { openingVaultCreation = false; }
  }
  // A choice belongs to the Settings it was made in, not to a later opening.
  let selectingVault = false, opening = {};
  const stopOpening = watch(isVisible, visible => { if (!visible) opening = {}; }, { flush: "sync" });
  async function requestSelectVault(vault) {
    const currentVaultId = config()?.vaultId;
    if (selectingVault || !isVisible() || vault.id === currentVaultId) return false;
    const credential = identityControllers?.captureCredential?.() ?? (() => true);
    const current = () => credential() && config()?.vaultId === currentVaultId && isVisible();
    const targetPage = isPluginSettingsPage(currentPage.value) ? "core:plugins" : currentPageId.value;
    const chosenIn = opening;
    selectingVault = true;
    try {
      if (!await vaultOpens(vault) || chosenIn !== opening) return false;
      return await closeSettings("switching vaults", { current, then: () => onSelectVault(vault, targetPage) });
    } finally { selectingVault = false; }
  }
  async function reloadCurrentPage() {
    const id = currentPageId.value;
    let loading;
    await departures.leave({ reason: "reloading", steps: () => [pageStep(() => [id])], commit() { loading = pageState.load(id); } });
    await loading;
  }
  function askRisk(title, message, confirmText, confirmStyle) {
    if (!confirmText || !['cta','danger'].includes(confirmStyle)) throw Error('Risk decisions require an explicit action label and style');
    if (riskResolve) return Promise.resolve(false);
    riskTitle.value = title; riskMessage.value = message; riskConfirmText.value = confirmText; riskConfirmStyle.value = confirmStyle; riskVisible.value = true;
    return new Promise(resolve => { riskResolve = resolve; });
  }
  /** A confirmed discard is only for the account, vault and access it was asked in. */
  async function askDiscard(title, message, confirmText) {
    const session = sessionKey();
    return await askRisk(title, message, confirmText, 'danger') && session === sessionKey();
  }
  function resolveRisk(value) { riskVisible.value = false; riskResolve?.(value); riskResolve = null; }
  async function approveScope(id, kind, scope) {
    const view = permissions.snapshot(id).view;
    if (scope.type === "all" && !await askRisk("Approve all hosts", `Approve all hosts and all ports for ${kind === 'imports' ? 'remote-code imports' : 'network data'} in ${pluginName(id)}? This broad grant is separate from Allow network.`, 'Approve all hosts', 'cta')) return false;
    return permissions.approve(id, kind, scope, view);
  }
  async function deleteScope(id, kind, row) {
    const view = permissions.snapshot(id).view, coverage = row.approvalCoverage;
    if (coverage.some(scope => permissionScopeKey(scope) !== permissionScopeKey(row.scope)) && !await askRisk("Remove covering approvals", `Revoking this host requires deleting covering approvals: ${coverage.map(scope => scope.type === 'all' ? 'All hosts' : scope.authority).join(', ')}. Other hosts covered by those grants also lose access unless another approval covers them.`, 'Remove approvals', 'danger')) return false;
    return permissions.remove(id, kind, coverage, view);
  }
  const togglePermissionMaster = id => permissions.setMaster(id, !permissions.snapshot(id).view?.allowNetwork);
  const permissionHostAction = (id, kind, row) => row.action?.kind === 'remove' ? deleteScope(id, kind, row) : approveScope(id, kind, row.scope);
  async function discardPermission(id) {
    if (!await askDiscard("Discard choice?", `Discard retained unsaved permission choices for ${pluginName(id)}? This does not undo a committed server decision.`, 'Discard choice')) return false;
    return permissions.discard(id);
  }
  async function resolvePermissionDeparture(ids, reason, confirmedDecision) {
    const session = sessionKey(), page = id => ({ id: "core:plugins", label: `Permissions for ${pluginName(id)}`, plugin: id });
    if (ids.some(id => permissions.snapshot(id).busy || permissions.snapshot(id).reviewing)) await permissions.settle();
    const busy = ids.find(id => permissions.snapshot(id).busy);
    if (busy !== undefined) return blocked("busy", page(busy));
    const unread = ids.find(id => { const { unknown, readBack, left } = permissions.snapshot(id); return unknown && !readBack && !left; });
    if (unread !== undefined) return blocked("unconfirmed", page(unread));
    if (confirmedDecision === SETTLE) return PROCEED;
    const changed = ids.filter(id => permissions.departureIds().includes(id));
    if (!changed.length) return PROCEED;
    const pages = changed.map(id => ({ page: page(id), canSave: !!permissions.snapshot(id).draft }));
    const decision = confirmedDecision ?? await askDeparture({ reason, pages, canSave: pages.every(page => page.canSave) });
    // Permission choices belong to the session that read them.
    const contextChanged = id => blocked("changed", page(id), { edits: permissions.recoveryIds().includes(id) ? "kept" : "lost" });
    if (session !== sessionKey()) return contextChanged(changed[0]);
    if (!["save", "retry", "discard"].includes(decision)) return KEPT;
    for (const id of changed) {
      if (decision === "discard" ? permissions.discard(id) : await permissions.retry(id)) continue;
      const { busy, unknown } = permissions.snapshot(id);
      return session !== sessionKey() ? contextChanged(id) : blocked(busy ? "busy" : unknown ? "unconfirmed" : "failed", page(id));
    }
    return PROCEED;
  }
  async function managePlugin(id) {
    if (!await selectPage('core:plugins')) return false;
    const row=pluginRows.value.find(row=>row.id===id);
    return row?.hasServer ? changeExpansion(id) : true;
  }
  async function changeExpansion(next) {
    const previous = expandedPluginId.value;
    let changed = false, loading;
    function commit() {
      if (next && !pluginRows.value.some(row => row.id === next && row.hasServer)) return;
      expandedPluginId.value = next; changed = true;
      if (next) { permissions.open(next); loading = permissions.load(next); }
    }
    const steps = () => previous && previous !== next ? [permissionStep(() => [previous])] : [];
    await departures.leave({ reason: "collapsing plugin permissions", steps, commit });
    await loading;
    return changed;
  }
  const toggleExpansion=id=>changeExpansion(expandedPluginId.value===id?null:id);
  async function resolveCoreDeparture(reason, confirmedDecision) {
    if (!core.hasWork()) return PROCEED;
    const current = captureBrand();
    // Branding drafts stay with their vault, so a changed context keeps them.
    function unsettled() {
      if (!current()) return blocked("changed", brandingPage, { edits: "kept" });
      const { busy, unknown } = core.brandSnapshot();
      return busy ? blocked("busy", brandingPage) : unknown ? blocked("unconfirmed", brandingPage) : null;
    }
    await core.settle();
    const waiting = unsettled();
    if (waiting) return waiting;
    if (confirmedDecision === SETTLE || !core.hasWork()) return PROCEED;
    const decision = confirmedDecision ?? await askDeparture({ reason, pages: [{ page: { label: 'Branding' }, canSave: writable() }], canSave: writable() });
    if (!["save", "retry", "discard"].includes(decision)) return KEPT;
    if (!current()) return unsettled();
    if (decision === "discard") return core.discardBrand() ? PROCEED : unsettled() ?? blocked("failed", brandingPage);
    const saved = await core.saveBrand();
    await core.settle();
    return unsettled() ?? (saved && !core.hasWork() ? PROCEED : blocked("failed", brandingPage));
  }
  async function cancelBranding() { const current = captureBrand(); return await core.settle() && current() && core.discardBrand(); }
  async function discardDriverDraft(id) {
    const sync = syncs.current;
    if (!await askDiscard('Discard edits?', 'Discard your unsaved settings and key input for this sync instance?', 'Discard edits')) return false;
    return sync.discard(id);
  }
  async function cancelDriverAdd() { return await syncs.current.cancelAdd(); }
  async function resetCoreBranding() {
    const current = captureBrand();
    if (await askRisk('Reset branding?', core.resetMessage(), 'Reset branding', 'danger') && current()) await core.saveBrand(true);
  }
  function parentPath(path) { return path.split('/').slice(0, -1).join('/'); }
  function closePathChoice() { pathTicket++; pathChoice.value = null; pathEntries.value = []; pathLoading.value=false; return true; }
  async function browseField(id, field) {
    if (!writable() || !pageState.snapshot(id).available) return;
    pathChoice.value = { id, field, root: '' }; await loadPathChoices('');
  }
  async function loadPathChoices(root) {
    const choice = pathChoice.value; if (!choice) return; const ticket = ++pathTicket; pathChoiceError.value = ''; pathLoading.value=true;
    const session = sessionKey(), operation = pathOwner.operation();
    let timer;
    try {
      const { value: tree } = await Promise.race([pathOwner.dispatch(operation, root), new Promise((_, reject) => { timer = clock.setTimeout(() => reject(Error('Host path choices could not be loaded within the deadline.')), 5000); })]);
      const entries = tree.folders.map(entry => ({ path: entry.path, label: entry.name, directory: true }));
      if (choice.field.type === 'file') for (const note of tree.notes) entries.push({ path: `${note.path}.md`, label: `${note.title}.md`, directory: false });
      const captured = entries.filter(entry => choice.field.type === 'file' || entry.directory).sort((a,b)=>Number(b.directory)-Number(a.directory)||a.label.localeCompare(b.label));
      pathOwner.deliver(operation, "choices", { operation, session, ticket, choice, root, entries: captured });
    } catch (error) { pathOwner.deliver(operation, "failed", { operation, session, ticket, choice, message: error.message }); }
    finally { clock.clearTimeout(timer); if(ticket===pathTicket) pathLoading.value=false; void pathOwner.release(operation); }
  }
  function selectPath(path) {
    const choice = pathChoice.value; if (!choice) return;
    const snapshot = pageState.snapshot(choice.id);
    if (!writable() || !snapshot.available || snapshot.changedDescriptor) return;
    pageState.edit(choice.id, choice.field.key, path); pageState.commit(choice.id, choice.field.key); closePathChoice();
  }
  const choosePathEntry = entry => entry.directory ? loadPathChoices(entry.path) : selectPath(entry.path);
  function dispose() {
    departures.stay(); decideDeparture("cancel"); resolveRisk(false); closePathChoice(); disposeParticipant();
    syncs.dispose(); inventories.dispose(); sources.dispose(); const pagesClosing = pageState.dispose(); core.dispose(); if (ownsPermissions) permissions.dispose();
    stopPages(); stopSync(); stopSources(); stopOpening(); stopCatalog(); stopPathSession();
    return Promise.all([pathOwner.dispose(), pagesClosing]);
  }
  return {
    state: readonly(reactive({ brandingSnapshot, keybindingSnapshot, appearanceSnapshot, attentionItems, versionLabel, currentPageId,
      riskVisible, riskTitle, riskMessage, riskConfirmText, riskConfirmStyle, pathChoice:pathChoiceView, pathEntries, pathChoiceError, pathCrumbs, pathLoading,
      departureVisible, departureMessage, departureCanSave, departureConfirmText, departureNotice, inventorySnapshot,
        groupedPages, inventoryPages, currentSnapshot, currentPage, currentPageStatus, currentPageIsPlugin, catalogPlugins, catalogPolicy, driverSnapshot,
      pluginRows, pluginRowGroups, pluginSources, pluginStepNotice, pluginReview, pluginBrowse, autoEnableView, autoUpdateView, pluginPageHeader, expandedPluginId })),
    core, permissions, pageState, get inventory() { return inventories.current; }, get sources() { return sources.current; }, get drivers() { return syncs.current; }, identityControllers, confirmDeparture: askDeparture,
    setRiskVisible: value => { riskVisible.value = value; },
    setDepartureVisible: value => { departureVisible.value = value; },
    openSettings, selectPage, requestClose, requestCreateVault, requestSelectVault, reloadCurrentPage, decideDeparture,
    stayOnPage: departures.stay, actOnDepartureNotice: departures.act, leaveAnyway: departures.leaveAnyway,
    togglePlugin, togglePluginRow, toggleAutoEnable, toggleAutoUpdate, toggleLineNumbers, toggleDebug, discardInventoryChoice, managePlugin, toggleExpansion,
    approveScope, deleteScope, togglePermissionMaster, permissionHostAction, discardPermission, resolveRisk,
    cancelBranding, discardDriverDraft, cancelDriverAdd, resetCoreBranding, parentPath, closePathChoice, browseField, loadPathChoices, selectPath, choosePathEntry, dispose,
  };
}
