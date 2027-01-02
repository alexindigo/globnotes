import { defineStore } from "pinia";
import { ref } from "vue";

export const useGlobalStore = defineStore("global", () => {
  const config = ref({});
  const notePaths = ref([]);
  const noteMeta = ref([]);
  // Whether those two are an answer: listRead.js's status, kept by noteIndex.js.
  const noteIndexStatus = ref("loading");
  // Most-recently-opened note paths this session (fed by note:open on the
  // bus); the quick switcher shows it when the query is empty.
  const recentlyOpened = ref([]);
  // Menu-invoked wizard: opens the setup dialog dismissibly, without
  // touching server state (the in-place update happens only on confirmation).
  const setupWizardRequested = ref(false);

  return {
    config,
    notePaths,
    noteMeta,
    noteIndexStatus,
    recentlyOpened,
    setupWizardRequested,
  };
});
