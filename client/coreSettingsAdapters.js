// SPDX-License-Identifier: LGPL-3.0-only
import { computed, reactive, watch } from "vue";
import { brandAssetUrl } from "./api.js";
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
    pending: false, inFlight: false, reviewing: false, submission: null, outcome: null, error: "", reload: 0, left: false });
  let disposed = false, wire = null, checking = null;
  const origin = key => getBrand()?.fields?.[key] ?? state.committed.fields?.[key];
  const canEdit = key => writable() && !origin(key)?.readonly;
  const blockedEdits = () => !canEdit('name') && state.name !== (state.committed.name ?? '') || !canEdit('accent') && (state.accentTouched || state.accentCleared);
  const hasResettableBranding = () => canEdit('name') && !!state.committed.name || canEdit('accent') && !!state.committed.accent || !!state.committed.files?.length;
  const busy = () => state.pending || state.inFlight || state.reviewing;
  const unknown = () => state.outcome?.kind === "unknown";
  // Left by the user while unconfirmed; it waits with its vault until reopened.
  const left = () => state.left && unknown();
  const canDiscard = () => !disposed && !busy() && !unknown();
  function writeAdmission() {
    const current = capture(), allowed = !disposed && !busy() && !state.outcome && current() && writable();
    return { current, save: allowed && brandDirty() && !blockedEdits(), reset: allowed && hasResettableBranding() };
  }
  function releaseUrl(slot) { if (state.urls[slot]) URL.revokeObjectURL(state.urls[slot]); state.urls[slot] = null; }
  function loadBrand() {
    if (disposed || state.loaded && (brandDirty() || busy() || state.outcome)) return;
    state.committed = copy(getBrand() ?? {}); state.name = state.committed.name ?? ""; state.accent = state.committed.accent ?? "#38bdf8";
    state.accentTouched = false; state.accentCleared = false; state.loaded = true; state.error = "";
    for (const slot of slots) { releaseUrl(slot); state.picked[slot] = null; state.remove[slot] = false; }
  }
  function brandDirty() {
    const submitted = state.outcome?.submitted ?? state.submission;
    return !!(state.loaded && (state.name !== (state.committed.name ?? "") || submitted && state.versions.name !== submitted.versions.name ||
      state.accentTouched || state.accentCleared || slots.some(slot => state.picked[slot] || state.remove[slot])));
  }
  function customFile(slot) { return state.committed.files?.find(file => file.startsWith(`${slot}.`)); }
  function brandSnapshot() {
    if (!state.loaded) loadBrand();
    const admission = writeAdmission();
    return { name: state.name, accent: state.accent, nameReadonly:!canEdit('name'), accentReadonly:!canEdit('accent'), namePin:pinExplanation(origin('name')), accentPin:pinExplanation(origin('accent')), accentCleared: state.accentCleared, dirty: brandDirty(), busy: busy(), reviewing: state.reviewing,
      slots: slots.map(id => ({ id, label: id === 'logo' ? 'Logo' : 'Icon', accept:brandFileAccept, help:brandFileHelp })), accept:brandFileAccept,
      canCancel:brandDirty() && canDiscard(), canSave:admission.save, canReset:admission.reset,
      pendingText:unknown() ? 'Waiting for the server to confirm…' : state.reviewing ? 'Reading current branding…' : 'Saving branding…',
      writable: writable(), unknown: unknown(), error: state.error, canRetry: !!state.outcome && !busy() && readable(),
      hasBranding: !!(state.committed.name || state.committed.accent || state.committed.files?.length),
      files: Object.fromEntries(slots.map(slot => [slot, { picked: !!state.picked[slot], present: !!customFile(slot), removed: state.remove[slot],
        preview: state.urls[slot] || (customFile(slot) && !state.remove[slot] ? brandAssetUrl(customFile(slot), state.reload, prefix) : null) }])) };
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
    const live = current(), projection = live && fresh.committed !== true;
    // A retired wire can settle the original vault's write, but only a
    // current read may install its data as that vault's new baseline.
    state.outcome = projection ? null : { kind: "committed", submitted };
    state.error = live ? "" : "Read current branding before saving again.";
    if (!live) return;
    const baseline = projection ? fresh : state.committed;
    if (state.versions.name === submitted.versions.name) state.name = baseline.name ?? "";
    if (state.versions.accent === submitted.versions.accent) { state.accent = baseline.accent ?? "#38bdf8"; state.accentTouched = false; state.accentCleared = false; }
    for (const slot of slots) if (state.versions[slot] === submitted.versions[slot]) { releaseUrl(slot); state.picked[slot] = null; state.remove[slot] = false; }
    if (projection) project(fresh, current);
  }
  async function saveBrand(reset = false) {
    if (!state.loaded) loadBrand();
    const { current, save, reset: canReset } = writeAdmission();
    if (!(reset ? canReset : save)) return false;
    const submitted = { versions: { ...state.versions }, reset }, form = new FormData();
    if (reset) { if(canEdit('name'))form.append("name", ""); if(canEdit('accent'))form.append("accent", ""); form.append("removeLogo", "true"); form.append("removeIcon", "true"); }
    else {
      if (state.name !== (state.committed.name ?? "")) form.append("name", state.name);
      if (state.accentCleared) form.append("accent", ""); else if (state.accentTouched) form.append("accent", state.accent);
      for (const slot of slots) { if (state.picked[slot]) form.append(slot, state.picked[slot]); if (state.remove[slot]) form.append(slot === "logo" ? "removeLogo" : "removeIcon", "true"); }
    }
    if (form.keys().next().done) return false;
    state.pending = true; state.inFlight = true; state.error = ""; state.submission = submitted;
    const finished = () => {
      if (state.pending || state.inFlight) return;
      state.submission = null;
      if (state.outcome?.kind === "committed" && current() && readable()) void reviewBrand();
    };
    let dispatched = false;
    wire = Promise.resolve().then(() => {
      if (!current() || !writable()) return null;
      dispatched = true;
      return writeBrand(form);
    }).then(fresh => {
      if (fresh && !disposed) acknowledge(submitted, fresh, current);
      return fresh;
    }).finally(() => {
      if (!disposed) { state.inFlight = false; finished(); }
    });
    try { return !!(await observe(wire)) && current(); }
    catch (error) {
      if (!disposed && dispatched && state.outcome?.kind !== "committed") {
        state.outcome = { kind: "unknown", submitted, form };
        state.error = current() ? error.response?.data?.detail ?? error.message : "Read current branding before saving again.";
      }
      return false;
    } finally { if (!disposed) { state.pending = false; finished(); } }
  }
  function reviewBrand() {
    const current = capture();
    if (!current() || !readable() || busy()) return Promise.resolve(false);
    const check = reviewCurrent(current).finally(() => { if (checking === check) checking = null; });
    return checking = check;
  }
  async function reviewCurrent(current) {
    const outcome = state.outcome, submitted = outcome?.submitted;
    const receipt = outcome?.kind === "committed", uncertain = outcome?.kind === "unknown" ? outcome : null;
    const observed = { ...state.versions };
    const unchanged = key => state.versions[key] === (submitted?.versions[key] ?? observed[key]);
    state.reviewing = true;
    try {
      const fresh = await observe(Promise.resolve().then(() => current() && readable() ? readBrand() : null), "Current branding could not be read within the deadline; your choices are retained.");
      if (!current() || !readable() || !fresh || state.outcome !== outcome) return false;
      const old = state.committed;
      const nameRequested = uncertain?.form.get("name");
      if (unchanged("name") && (receipt || state.name === (old.name ?? "") || nameRequested === (fresh.name ?? ""))) state.name = fresh.name ?? "";
      const accentRequested = uncertain?.form.get("accent");
      if (unchanged("accent") && (receipt || !state.accentTouched && !state.accentCleared || (fresh.accent ?? "") === accentRequested)) {
        state.accent = fresh.accent ?? "#38bdf8"; state.accentTouched = false; state.accentCleared = false;
      }
      for (const slot of slots) {
        if (!unchanged(slot)) continue;
        if (receipt) { releaseUrl(slot); state.picked[slot] = null; state.remove[slot] = false; }
        else if (state.remove[slot] && !fresh.files?.some(file => file.startsWith(`${slot}.`))) state.remove[slot] = false;
      }
      if (uncertain?.submitted.reset && ["name", "accent"].every(key => !uncertain.form.has(key) || (fresh[key] ?? "") === uncertain.form.get(key)) && !fresh.files?.length) {
        const submitted = uncertain.submitted;
        if (state.versions.name === submitted.versions.name) state.name = fresh.name ?? "";
        if (state.versions.accent === submitted.versions.accent) { state.accent = fresh.accent ?? "#38bdf8"; state.accentTouched = false; state.accentCleared = false; }
        for (const slot of slots) if (state.versions[slot] === submitted.versions[slot]) { releaseUrl(slot); state.picked[slot] = null; state.remove[slot] = false; }
      }
      // File names cannot acknowledge uploaded bytes. Keep chosen File drafts
      // until a successful response, explicit retry, or explicit discard.
      state.outcome = null; state.error = "";
      project(fresh, current);
      return true;
    } catch (error) { if (current() && readable()) state.error = error.message; return false; }
    finally { if (!disposed) state.reviewing = false; }
  }
  async function settle() {
    if (state.inFlight) { try { await observe(wire); } catch {} }
    await checking; // a check of its own, or the read that follows a receipt
    return !busy() && (!unknown() || left());
  }
  function discardBrand() {
    if (!canDiscard()) return false;
    if (state.outcome?.kind === "committed") {
      // Discard local edits, not the obligation to read the committed baseline.
      state.outcome = { kind: "committed", submitted: { versions: { ...state.versions } } };
      state.name = state.committed.name ?? ""; state.accent = state.committed.accent ?? "#38bdf8";
      state.accentTouched = false; state.accentCleared = false;
      for (const slot of slots) { releaseUrl(slot); state.picked[slot] = null; state.remove[slot] = false; }
    } else { state.loaded = false; loadBrand(); }
    return true;
  }
  function resetMessage() { const parts = []; if (canEdit('name') && state.committed.name) parts.push(`name "${state.committed.name}"`); if (canEdit('accent') && state.committed.accent) parts.push(`accent ${state.committed.accent}`); if (state.committed.files?.length) parts.push(`${state.committed.files.length} uploaded files (${state.committed.files.join(", ")})`); return `This clears ${parts.join(", ")}. Unsaved branding choices are also replaced only when this reset succeeds. ${origin('name')?.readonly || origin('accent')?.readonly ? 'Pinned settings remain unchanged.' : 'The instance returns to default globnotes branding.'}`; }

  return { loadBrand, brandSnapshot, editBrand, clearAccent, chooseFile, discardFile, removeFile, saveBrand, resetMessage, reviewBrand, discardBrand, settle,
    hasWork: () => !left() && (brandDirty() || busy() || unknown()),
    leaveUnconfirmed() { state.left = unknown(); }, openBrand() { state.left = false; },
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
    "resetMessage", "reviewBrand", "discardBrand", "settle", "hasWork", "leaveUnconfirmed", "openBrand"].map(name => [name, (...args) => branding()[name](...args)]));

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
