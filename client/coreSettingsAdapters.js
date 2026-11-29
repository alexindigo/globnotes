// SPDX-License-Identifier: LGPL-3.0-only
import { computed, reactive, watch } from "vue";
import { readPathPrefix } from "./pathPrefix.js";
import { publish, TOPICS } from "./bus/index.js";
import { commandRegistry } from "./commands.js";
import { debugEnabled, toggleDebug } from "./debug.js";
import { saveViewLineNumbers, viewLineNumbers } from "./pluginSettings.js";
import { currentTheme, setTheme, themePreviews } from "./themes.js";
import { CUSTOM_BASE_LAYER_ID, CUSTOM_LAYER_ID, LAYER_ORDER, LAYERS } from "./keybindings/layers.js";
import { isMac, platformKey } from "./keybindings/keys.js";
import { pinExplanation } from "./configurationProvenance.js";
import { currentLayerId, customOverridesMap, effectiveBindings, isCustomLayer, removeCustomBinding, setCustomBinding, setLayer } from "./keybindings/store.js";

const slots = ["logo", "icon"];
const brandFileTypes=[['SVG',['.svg']],['PNG',['.png']],['JPG',['.jpg','.jpeg']],['WebP',['.webp']],['GIF',['.gif']],['ICO',['.ico']]];
const brandFileAccept=brandFileTypes.flatMap(([,extensions])=>extensions).join(',');
const brandFileHelp=brandFileTypes.map(([label])=>label).join(', ');
const namedKeys = new Set(["Enter", "Tab", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
const copy = value => JSON.parse(JSON.stringify(value));
async function observe(wire, message = "Branding write outcome is unknown; review current status before an explicit retry.") {
  let timer;
  try { return await Promise.race([wire, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(message)), 5000); })]); }
  finally { clearTimeout(timer); }
}

/** One vault's branding baseline, field drafts and wire outcomes. */
function createBrandingDraft({ getBrand, applyBrand, writable, readable, writeBrand, readBrand, capture }) {
  const prefix = readPathPrefix();
  const state = reactive({ loaded: false, committed: {}, name: "", accent: "#38bdf8", accentTouched: false, accentCleared: false,
    picked: { logo: null, icon: null }, urls: { logo: null, icon: null }, remove: { logo: false, icon: false }, versions: { name: 0, accent: 0, logo: 0, icon: 0 },
    pending: false, inFlight: false, reviewing: false, unknown: false, readBack: false, receipt: null, error: "", reload: 0 });
  let disposed = false, wire = null, uncertain = null;
  const origin = key => getBrand()?.fields?.[key] ?? state.committed.fields?.[key];
  const canEdit = key => writable() && !origin(key)?.readonly;
  const blockedEdits = () => !canEdit('name') && state.name !== (state.committed.name ?? '') || !canEdit('accent') && (state.accentTouched || state.accentCleared);
  const hasResettableBranding = () => canEdit('name') && !!state.committed.name || canEdit('accent') && !!state.committed.accent || !!state.committed.files?.length;
  function releaseUrl(slot) { if (state.urls[slot]) URL.revokeObjectURL(state.urls[slot]); state.urls[slot] = null; }
  function loadBrand() {
    if (disposed || state.loaded && (brandDirty() || state.pending || state.inFlight || state.reviewing || state.unknown || state.receipt)) return;
    state.committed = copy(getBrand() ?? {}); state.name = state.committed.name ?? ""; state.accent = state.committed.accent ?? "#38bdf8";
    state.accentTouched = false; state.accentCleared = false; state.loaded = true; state.error = "";
    for (const slot of slots) { releaseUrl(slot); state.picked[slot] = null; state.remove[slot] = false; }
  }
  function brandDirty() { return state.loaded && (state.name !== (state.committed.name ?? "") || state.receipt && state.versions.name !== state.receipt.versions.name || state.accentTouched || state.accentCleared || slots.some(slot => state.picked[slot] || state.remove[slot])); }
  function customFile(slot) { return state.committed.files?.find(file => file.startsWith(`${slot}.`)); }
  function brandSnapshot() {
    if (!state.loaded) loadBrand();
    return { name: state.name, accent: state.accent, nameReadonly:!canEdit('name'), accentReadonly:!canEdit('accent'), namePin:pinExplanation(origin('name')), accentPin:pinExplanation(origin('accent')), accentCleared: state.accentCleared, dirty: brandDirty(), busy: state.pending || state.inFlight || state.reviewing, reviewing: state.reviewing,
      slots: slots.map(id => ({ id, label: id === 'logo' ? 'Logo' : 'Icon', accept:brandFileAccept, help:brandFileHelp })), accept:brandFileAccept,
      canCancel:!!brandDirty() && !state.pending && !state.inFlight && !state.reviewing && !state.unknown,
      canSave:writable() && !blockedEdits() && !!brandDirty() && !state.pending && !state.inFlight && !state.reviewing && !state.unknown && !state.receipt,
      canReset:writable() && !state.pending && !state.inFlight && !state.reviewing && hasResettableBranding(),
      pendingText:state.unknown ? 'Waiting for the server to confirm…' : state.reviewing ? 'Reading current branding…' : 'Saving branding…',
      writable: writable(), unknown: state.unknown, error: state.error, canRetry: !!(state.unknown || state.receipt) && !state.inFlight,
      hasBranding: !!(state.committed.name || state.committed.accent || state.committed.files?.length),
      files: Object.fromEntries(slots.map(slot => [slot, { picked: !!state.picked[slot], present: !!customFile(slot), removed: state.remove[slot],
        preview: state.urls[slot] || (customFile(slot) && !state.remove[slot] ? `${prefix}/_/brand/${customFile(slot)}?v=${state.reload}` : null) }])) };
  }
  function editBrand(key, value) {
    if (!canEdit(key)) return;
    if (!state.loaded) loadBrand(); state.versions[key]++;
    if (key === "name") state.name = value;
    if (key === "accent") { state.accent = value; state.accentTouched = true; state.accentCleared = false; }
  }
  function clearAccent() { if (!canEdit('accent')) return; if (!state.loaded) loadBrand(); state.versions.accent++; state.accentTouched = false; state.accentCleared = true; }
  function chooseFile(slot, file) { if (!writable() || !file) return; if (!state.loaded) loadBrand(); state.versions[slot]++; releaseUrl(slot); state.picked[slot] = file; state.urls[slot] = URL.createObjectURL(file); state.remove[slot] = false; }
  function discardFile(slot) { if (!writable()) return; if (!state.loaded) loadBrand(); state.versions[slot]++; releaseUrl(slot); state.picked[slot] = null; }
  function removeFile(slot) { if (!writable()) return; if (!state.loaded) loadBrand(); state.versions[slot]++; state.remove[slot] = true; }
  function project(fresh, current) {
    state.committed = copy(fresh); state.reload++;
    applyBrand(fresh);
    if (current()) publish(TOPICS.BRAND_CHANGE, fresh);
  }
  function acknowledge(submitted, fresh, current) {
    const projection = fresh.committed !== true;
    const baseline = projection ? fresh : state.committed;
    if (state.versions.name === submitted.versions.name) state.name = baseline.name ?? "";
    if (state.versions.accent === submitted.versions.accent) { state.accent = baseline.accent ?? "#38bdf8"; state.accentTouched = false; state.accentCleared = false; }
    for (const slot of slots) if (state.versions[slot] === submitted.versions[slot]) { releaseUrl(slot); state.picked[slot] = null; state.remove[slot] = false; }
    state.receipt = projection ? null : submitted;
    state.unknown = false; state.readBack = false; state.error = ""; uncertain = null;
    if (projection) project(fresh, current);
  }
  async function saveBrand(reset = false) {
    const current = capture();
    if (!current() || !writable() || state.pending || state.inFlight || state.reviewing || state.receipt || (state.unknown && !state.readBack)) return false;
    if (!state.loaded) loadBrand();
    if (!reset && blockedEdits()) return false;
    const submitted = { versions: { ...state.versions }, reset }, form = new FormData();
    if (reset) { if(canEdit('name'))form.append("name", ""); if(canEdit('accent'))form.append("accent", ""); form.append("removeLogo", "true"); form.append("removeIcon", "true"); }
    else {
      if (state.name !== (state.committed.name ?? "")) form.append("name", state.name);
      if (state.accentCleared) form.append("accent", ""); else if (state.accentTouched) form.append("accent", state.accent);
      for (const slot of slots) { if (state.picked[slot]) form.append(slot, state.picked[slot]); if (state.remove[slot]) form.append(slot === "logo" ? "removeLogo" : "removeIcon", "true"); }
    }
    if (form.keys().next().done) return false;
    state.pending = true; state.inFlight = true; state.error = ""; state.readBack = false;
    let observed = false, receiptOnly = false;
    const settle = fresh => {
      receiptOnly = fresh.committed === true;
      acknowledge(submitted, fresh, current);
    };
    const refreshAfterReceipt = () => {
      if (receiptOnly && current() && readable() && !state.pending && !state.inFlight) {
        receiptOnly = false;
        void reviewBrand();
      }
    };
    wire = Promise.resolve().then(() => current() && writable() ? writeBrand(form) : null);
    wire.then(fresh => { if (fresh && !observed && current() && state.unknown) settle(fresh); }, () => {})
      .finally(() => { if (!disposed) { state.inFlight = false; refreshAfterReceipt(); } }).catch(() => {});
    try { const fresh = await observe(wire); observed = true; if (!current() || !fresh) return false; settle(fresh); return true; }
    catch (error) { if (current()) { state.error = error.response?.data?.detail ?? error.message; state.unknown = true; uncertain = { submitted, form }; } return false; }
    finally { if (!disposed) { state.pending = false; refreshAfterReceipt(); } }
  }
  async function reviewBrand() {
    const current = capture();
    if (!current() || !readable() || state.inFlight || state.pending || state.reviewing) return false;
    const submitted = state.receipt ?? uncertain?.submitted;
    const observed = { ...state.versions };
    const unchanged = key => state.versions[key] === (submitted?.versions[key] ?? observed[key]);
    state.reviewing = true;
    try {
      const fresh = await observe(Promise.resolve().then(() => current() && readable() ? readBrand() : null), "Current branding could not be read within the deadline; your choices are retained.");
      if (!current() || !readable() || !fresh) return false;
      const old = state.committed;
      const nameRequested = uncertain?.form.get("name");
      if (unchanged("name") && (state.receipt || state.name === (old.name ?? "") || nameRequested === (fresh.name ?? ""))) state.name = fresh.name ?? "";
      const accentRequested = uncertain?.form.get("accent");
      if (unchanged("accent") && (state.receipt || !state.accentTouched && !state.accentCleared || (fresh.accent ?? "") === accentRequested)) {
        state.accent = fresh.accent ?? "#38bdf8"; state.accentTouched = false; state.accentCleared = false;
      }
      for (const slot of slots) {
        if (unchanged(slot) && state.remove[slot] && !fresh.files?.some(file => file.startsWith(`${slot}.`))) state.remove[slot] = false;
      }
      if (uncertain?.submitted.reset && ["name", "accent"].every(key => !uncertain.form.has(key) || (fresh[key] ?? "") === uncertain.form.get(key)) && !fresh.files?.length) {
        const submitted = uncertain.submitted;
        if (state.versions.name === submitted.versions.name) state.name = fresh.name ?? "";
        if (state.versions.accent === submitted.versions.accent) { state.accent = fresh.accent ?? "#38bdf8"; state.accentTouched = false; state.accentCleared = false; }
        for (const slot of slots) if (state.versions[slot] === submitted.versions[slot]) { releaseUrl(slot); state.picked[slot] = null; state.remove[slot] = false; }
      }
      // File names cannot acknowledge uploaded bytes. Keep chosen File drafts
      // until a successful response, explicit retry, or explicit discard.
      state.receipt = null; state.unknown = false; state.readBack = true; state.error = ""; uncertain = null;
      project(fresh, current);
      return true;
    } catch (error) { if (current() && readable()) state.error = error.message; return false; }
    finally { if (!disposed) state.reviewing = false; }
  }
  async function settle() { if (state.inFlight) { try { await observe(wire); } catch {} } return !state.inFlight && !state.pending && !state.reviewing && !state.unknown; }
  function discardBrand() { if (disposed || state.pending || state.inFlight || state.reviewing || (state.unknown && !state.readBack)) return false; state.unknown = false; state.receipt = null; state.loaded = false; loadBrand(); return true; }
  function resetMessage() { const parts = []; if (canEdit('name') && state.committed.name) parts.push(`name "${state.committed.name}"`); if (canEdit('accent') && state.committed.accent) parts.push(`accent ${state.committed.accent}`); if (state.committed.files?.length) parts.push(`${state.committed.files.length} uploaded files (${state.committed.files.join(", ")})`); return `This clears ${parts.join(", ")}. Unsaved branding choices are also replaced only when this reset succeeds. ${origin('name')?.readonly || origin('accent')?.readonly ? 'Pinned settings remain unchanged.' : 'The instance returns to default globnotes branding.'}`; }

  return { loadBrand, brandSnapshot, editBrand, clearAccent, chooseFile, discardFile, removeFile, saveBrand, resetMessage, reviewBrand, discardBrand, settle,
    hasWork: () => !!(brandDirty() || state.pending || state.inFlight || state.reviewing || state.unknown),
    dispose() { if (!disposed) { disposed = true; slots.forEach(releaseUrl); } } };
}

/** Core effects and vault-owned File drafts. Pages receive only snapshots/callbacks. */
export function createCoreSettingsAdapters({ getBrand, applyBrand, writable, readable = writable, writeBrand, readBrand,
  sessionKey = () => "settings", getVault = () => "settings" }) {
  const drafts = new Map(), state = reactive({ capturing: null });
  let disposed = false, generation = 0;
  const stopVault = watch(getVault, () => { generation++; }, { flush: "sync" });
  function branding() {
    const vault = getVault(), isActive = () => !disposed && vault != null && getVault() === vault;
    if (!drafts.has(vault)) drafts.set(vault, createBrandingDraft({ getBrand, applyBrand, writable: () => isActive() && writable(),
      readable: () => isActive() && readable(), writeBrand, readBrand, capture() {
        const session = sessionKey(), own = generation;
        return () => isActive() && own === generation && session != null && session === sessionKey();
      } }));
    return drafts.get(vault);
  }
  const brandActions = Object.fromEntries(["loadBrand", "brandSnapshot", "editBrand", "clearAccent", "chooseFile", "discardFile", "removeFile", "saveBrand",
    "resetMessage", "reviewBrand", "discardBrand", "settle", "hasWork"].map(name => [name, (...args) => branding()[name](...args)]));

  const layers = LAYER_ORDER.map(id => id === CUSTOM_LAYER_ID ? { id, label: "Custom", description: `Starts as a copy of ${LAYERS[CUSTOM_BASE_LAYER_ID].label}; overrides are stored in this browser.` } : LAYERS[id]);
  function display(binding) { if (!binding) return "Unassigned"; const key = platformKey(binding); return binding.alias ? `${key} or ${display(binding.alias)}` : key; }
  const bindings = computed(() => {
    const effective = effectiveBindings(), overrides = customOverridesMap(), base = LAYERS[CUSTOM_BASE_LAYER_ID].bindings, groups = new Map();
    const commands = [...commandRegistry.value], present = new Set(commands.map(command => command.id));
    for (const id of Object.keys(overrides)) if (!present.has(id) && id.startsWith("plugin:")) commands.push({ id, label: id, group: "Dormant plugin commands", dormant: true });
    for (const command of commands) { const name = command.group || "Plugins"; if (!groups.has(name)) groups.set(name, []); groups.get(name).push({ action: command.id, label: command.label,
      display: display(effective[command.id] ?? (command.dormant ? overrides[command.id] : null)), assigned:!!(effective[command.id] ?? (command.dormant ? overrides[command.id] : null)), dormant: !!command.dormant,
      modified: isCustomLayer() && Object.hasOwn(overrides, command.id) && JSON.stringify(base[command.id]) !== JSON.stringify(overrides[command.id]) }); }
    return [...groups].map(([name, rows]) => ({ name, rows }));
  });
  function startCapture(action) { if (isCustomLayer() && !state.capturing) state.capturing = action; }
  function stopCapture() { state.capturing = null; }
  function captureKey(event) {
    if (!state.capturing) return false;
    event.preventDefault(); if (event.key === "Escape") { stopCapture(); return true; }
    if (event.key.length !== 1 && !namedKeys.has(event.key)) return true;
    const parts = []; if (event.ctrlKey) parts.push("Ctrl"); if (event.metaKey) parts.push("Cmd"); if (event.altKey) parts.push("Alt"); if (event.shiftKey) parts.push("Shift"); parts.push(event.key.length === 1 ? event.key.toUpperCase() : event.key);
    const mac = parts.join("+"), other = isMac() ? mac.replace("Cmd+", "Ctrl+") : mac;
    setCustomBinding(state.capturing, { mac, other }); stopCapture(); return true;
  }
  function appearance() {
    const [system, ...previews] = themePreviews(), groups = new Map();
    for (const theme of previews) { if (!groups.has(theme.family)) groups.set(theme.family, []); groups.get(theme.family).push(theme); }
    return { system, families:[...groups].map(([label,themes]) => ({label,themes})), ids:[system.id,...previews.map(theme=>theme.id)] };
  }
  return { currentTheme, setTheme, appearance,
    layers, keybindings: () => ({ id: currentLayerId.value, description: (LAYERS[currentLayerId.value] ?? LAYERS[CUSTOM_BASE_LAYER_ID]).description, custom: isCustomLayer(), capturing: state.capturing, groups: bindings.value }),
    setLayer, startCapture, stopCapture, captureKey, resetBinding: removeCustomBinding, viewLineNumbers, saveViewLineNumbers, debugEnabled, toggleDebug,
    ...brandActions,
    dispose() { if (!disposed) { disposed = true; stopVault(); stopCapture(); for (const draft of drafts.values()) draft.dispose(); } } };
}
