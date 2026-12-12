import { ref, watch } from "vue";
import { publish, TOPICS } from "./bus/index.js";
import { readVaultPreference, vaultPreferenceKey, writeVaultPreference } from "./vaultPreferenceScope.js";

const STORAGE_KEY = "includeNested";

export const includeNested = ref(localStorage.getItem(STORAGE_KEY) !== "false");
watch(() => vaultPreferenceKey(STORAGE_KEY), () => {
  includeNested.value = readVaultPreference(STORAGE_KEY) !== "false";
}, { flush: "sync" });

export function setIncludeNested(value) {
  includeNested.value = value;
  writeVaultPreference(STORAGE_KEY, value);
  publish(TOPICS.SEARCH_INCLUDE_NESTED, { value });
}
