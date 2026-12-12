import { ref, watch } from "vue";
import { publish, TOPICS } from "./bus/index.js";
import { readVaultPreference, vaultPreferenceKey, writeVaultPreference } from "./vaultPreferenceScope.js";

const EXPANDED_KEY = "expandedFolders";
const RECENT_KEY = "sidebarRecent";
const VISIBLE_KEY = "sidebarVisible";
const PINNED_KEY = "sidebarPinned";

function readExpandedFolders() {
  const stored = readVaultPreference(EXPANDED_KEY);
  if (stored === null) return new Set();
  try {
    const paths = JSON.parse(stored);
    return new Set(Array.isArray(paths) ? paths : []);
  } catch {
    return new Set();
  }
}

export const expandedFolders = ref(
  new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) || "[]")),
);
export const sidebarRecent = ref(localStorage.getItem(RECENT_KEY) === "true");
export const sidebarVisible = ref(localStorage.getItem(VISIBLE_KEY) === "true");
export const sidebarPinned = ref(localStorage.getItem(PINNED_KEY) === "true");

watch(() => vaultPreferenceKey(EXPANDED_KEY), () => {
  expandedFolders.value = readExpandedFolders();
  sidebarRecent.value = readVaultPreference(RECENT_KEY) === "true";
  sidebarVisible.value = readVaultPreference(VISIBLE_KEY) === "true";
  sidebarPinned.value = readVaultPreference(PINNED_KEY) === "true";
}, { flush: "sync" });

export function setExpandedFolders(paths) {
  expandedFolders.value = new Set(paths);
  writeVaultPreference(EXPANDED_KEY, JSON.stringify([...expandedFolders.value]));
}

export function setSidebarRecent(value) {
  sidebarRecent.value = value;
  writeVaultPreference(RECENT_KEY, value ? "true" : "false");
  publish(value ? TOPICS.SIDEPANEL_SECTION_SHOW : TOPICS.SIDEPANEL_SECTION_HIDE, {
    section: "recent",
  });
}

export function setSidebarVisible(value) {
  sidebarVisible.value = value;
  writeVaultPreference(VISIBLE_KEY, String(value));
  // Opening has never published a fact; preserve the existing close-only event.
  if (!value) publish(TOPICS.SIDEPANEL_CLOSE, {});
}

export function setSidebarPinned(value) {
  sidebarPinned.value = value;
  writeVaultPreference(PINNED_KEY, String(value));
}
