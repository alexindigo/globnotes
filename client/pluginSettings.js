// Legacy browser-local render suppression preferences. Vault policy owns
// activation; ServerViewer passes these disabled ids with a render request
// to suppress renderers already enabled by the vault.

import { ref } from "vue";

import { publish, TOPICS } from "./bus/index.js";
import { useGlobalStore } from "./globalStore.js";
import { readVaultPreference, writeVaultPreference } from "./vaultPreferenceScope.js";

const AUTO_KEY = "autoEnablePlugins";
const SWITCHES_KEY = "pluginSwitches";
const VIEW_LINE_NUMBERS_KEY = "viewLineNumbers";

/** Reactive line-numbers-in-view-mode flag (default off) so the viewer
 * re-renders when the menu toggle changes. Mirrored to localStorage. */
export const viewLineNumbers = ref(
  localStorage.getItem(VIEW_LINE_NUMBERS_KEY) === "true",
);

export function loadViewLineNumbers() {
  return viewLineNumbers.value;
}

export function saveViewLineNumbers(value) {
  viewLineNumbers.value = value;
  localStorage.setItem(VIEW_LINE_NUMBERS_KEY, String(value));
  publish(TOPICS.SETTINGS_LINE_NUMBERS, { value });
}

export function loadAutoEnable() {
  const raw = readVaultPreference(AUTO_KEY);
  if (raw !== null) {
    return raw === "true";
  }
  // Default from the server config (GLOBNOTES_AUTO_ENABLE_PLUGINS).
  return useGlobalStore().config.autoEnablePlugins ?? true;
}

export function saveAutoEnable(value) {
  writeVaultPreference(AUTO_KEY, String(value));
  publish(TOPICS.PLUGIN_AUTO_ENABLE, { enabled: value });
}

/** Per-plugin tri-state: true = on, false = off, missing = follow the
 * auto-enable default. */
export function loadSwitches() {
  try {
    return JSON.parse(readVaultPreference(SWITCHES_KEY) ?? "{}");
  } catch {
    return {};
  }
}

export function saveSwitch(id, value) {
  const switches = loadSwitches();
  switches[id] = value;
  writeVaultPreference(SWITCHES_KEY, JSON.stringify(switches));
  publish(TOPICS.PLUGIN_TOGGLE, { id, enabled: value });
}

export function isPluginEnabled(id) {
  return loadSwitches()[id] ?? loadAutoEnable();
}

/** ids of every currently-disabled plugin, for the render request. */
export function disabledPluginIds(plugins) {
  return plugins.filter((p) => !isPluginEnabled(p.id)).map((p) => p.id);
}
