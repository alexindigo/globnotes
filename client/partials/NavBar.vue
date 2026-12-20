<template>
  <!-- No z-index on the band: the overlay backdrop (z-10) must dim it
       exactly like the body, and the drawer (z-40) still covers it.
       (The old z-20 served the sticky nav above a scrolling page — the
       scroller lives inside the page column now.) -->
  <nav
    class="relative flex w-full items-start justify-between bg-theme-background pt-4 align-top"
    :class="{ 'flex-wrap gap-y-2 sm:flex-nowrap': namedVaultName && !hideLogo }"
  >
    <div
      class="flex items-start"
      :class="{
        'min-w-0 flex-1': namedVaultName,
        'basis-full sm:basis-auto': namedVaultName && !hideLogo,
      }"
    >
      <div v-if="namedVaultName && !hideLogo" class="flex min-w-0 items-center gap-2 sm:gap-0">
        <RouterLink :to="homeTarget" class="shrink-0"><Logo responsive /></RouterLink>
        <div class="flex min-w-0 sm:relative">
          <button
            type="button"
            data-vault-switcher
            :aria-expanded="switcherOpen"
            aria-haspopup="menu"
            class="focus-ring hidden h-[46px] min-w-0 max-w-full items-center gap-0.5 rounded-md pl-0.5 pr-1.5 font-normal text-[#9CAFBF]/60 hover:bg-theme-background-elevated sm:inline-flex"
            :class="{ 'bg-theme-background-elevated': switcherOpen }"
            :style="{ fontFamily: 'Poppins, sans-serif', fontSize: '38px', lineHeight: '46px' }"
            @pointerdown.stop
            @click="toggleSwitcher"
          >
            <span class="truncate" data-vault-suffix>/{{ namedVaultName }}</span>
            <span class="grid size-8 shrink-0 place-items-center"><Icon :icon="tabChevronDown" size="18" /></span>
          </button>
          <button
            type="button"
            data-vault-switcher-phone
            :aria-expanded="switcherOpen"
            aria-haspopup="menu"
            class="focus-ring inline-flex min-h-9 min-w-0 max-w-full items-center gap-0.5 rounded-md border border-theme-border bg-theme-background pl-2.5 pr-1 text-sm font-medium text-[#9CAFBF]/60 hover:bg-theme-background-elevated sm:hidden"
            :class="{ 'bg-theme-background-elevated': switcherOpen }"
            @pointerdown.stop
            @click="toggleSwitcher"
          >
            <span class="truncate">{{ namedVaultName }}</span>
            <span class="grid size-6 shrink-0 place-items-center"><Icon :icon="tabChevronDown" size="16" /></span>
          </button>
          <VaultSwitcherMenu
            v-if="switcherOpen"
            class="absolute top-full z-30 mt-1.5 max-sm:max-w-[60vw] sm:left-0"
            :open="switcherOpen"
            v-bind="app.state.vaultSwitcher"
            :on-select="selectVault"
            :on-all-vaults="openVaultPicker"
            :on-create-vault="createVault"
            :on-close="closeSwitcher"
          />
        </div>
      </div>
      <template v-else-if="!namedVaultName">
        <RouterLink :to="homeTarget" v-if="!hideLogo"><Logo responsive /></RouterLink>
      </template>
    </div>
    <div
      class="flex items-center justify-end"
      :class="[namedVaultName ? 'shrink-0' : 'grow', { 'max-sm:ml-auto': namedVaultName && !hideLogo }]"
    >
      <!-- All Notes (browse the whole tree) -->
      <RouterLink
        :to="allNotesTarget"
        title="All notes"
      >
        <CustomButton :iconPath="allNotesIcon" title="All notes" />
      </RouterLink>
      <ConflictBadge v-if="conflictInbox" :snapshot="conflictInbox.state" />
      <SyncStatus v-if="syncStatus" :snapshot="syncStatus.state" :on-settings="openSyncSettings" />
      <!-- Search (unified jump + full-text) -->
      <CustomButton :iconPath="tabSearch" title="Search" @click="openSearch" />
      <!-- New Note -->
      <RouterLink v-if="showNewButton" :to="newTarget">
        <CustomButton :iconPath="tabEdit" title="New note" />
      </RouterLink>
      <CustomButton v-if="app && globalStore.config.principal?.kind === 'guest'" label="Sign in" @click="app.openSignIn" />
    </div>
  </nav>

</template>

<script setup>
import { tabChevronDown, tabSearch, tabEdit } from "../icons.js";
import { computed, inject, ref } from "vue";
import { RouterLink, useRoute } from "vue-router";
import CustomButton from "../components/CustomButton.vue";
import Logo from "../components/Logo.vue";
import Icon from "../components/Icon.vue";
import VaultSwitcherMenu from "../components/VaultSwitcherMenu.vue";
import { params, searchSortOptions } from "../constants.js";
import { useGlobalStore } from "../globalStore.js";
import { folderSearchTarget, newNoteTarget, vaultPageTarget } from "../notePath.js";
import { canCreateNote } from "../noteCreation.js";
import ConflictBadge from "../components/ConflictBadge.vue";
import { CONFLICT_INBOX } from "../conflictInbox.js";
import SyncStatus from "../components/SyncStatus.vue";
import { SYNC_STATUS } from "../syncStatusController.js";
import { IDENTITY_APPLICATION } from "../identityApplication.js";
import { logoVaultName } from "../vaultState.js";

const globalStore = useGlobalStore();
const app = inject(IDENTITY_APPLICATION, null);
const conflictInbox = inject(CONFLICT_INBOX, null);
const syncStatus = inject(SYNC_STATUS,null);
const openSyncSettings = () => emit("openSyncSettings");

// The All Notes badge: a live vault count rendered from the note index, with
// the list-details glyph as fallback before the index loads (or in an empty
// vault). Key-string lookup into ICON_PATHS's number-*-small family.
const noteCount = computed(() => globalStore.noteMeta.length);
const allNotesIcon = computed(() =>
  noteCount.value >= 100
    ? "tabNumber100Small"
    : noteCount.value > 0
      ? `tabNumber${noteCount.value}Small`
      : "tabViewList",
);
const route = useRoute();

const vaultTarget = computed(() => app?.vaults?.latestTarget());
const homeTarget = computed(() => vaultPageTarget({ name: "home" }, vaultTarget.value));
const namedVaultName = computed(() => logoVaultName(app?.vaults?.snapshot()));
const switcherOpen = ref(false);
let activeTrigger;

function toggleSwitcher(event) {
  activeTrigger = event.currentTarget;
  switcherOpen.value = !switcherOpen.value;
}

function closeSwitcher(restoreFocus = false) {
  switcherOpen.value = false;
  if (restoreFocus) activeTrigger?.focus();
}

function selectVault(vault) {
  closeSwitcher(true);
  return app.switchVault(vault);
}

function openVaultPicker() {
  closeSwitcher(true);
  return app.openVaultPicker();
}

function createVault() {
  closeSwitcher(true);
  return app.openVaultCreation();
}

const newTarget = computed(() => newNoteTarget({ route }, vaultTarget.value));
const allNotesTarget = computed(() => folderSearchTarget(undefined, {
  [params.searchTerm]: "*",
  [params.sortBy]: searchSortOptions.path,
}, vaultTarget.value));

defineProps({
  hideLogo: Boolean,
});

const emit = defineEmits(["toggleQuickSwitcher", "openSyncSettings"]);

function openSearch() {
  emit("toggleQuickSwitcher");
}

const showNewButton = computed(() => canCreateNote(globalStore.config));

</script>
