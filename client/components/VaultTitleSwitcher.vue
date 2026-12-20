<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <div class="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center justify-items-start gap-2 sm:gap-0">
    <slot />
    <button
      type="button"
      data-vault-switcher
      :data-vault-suffix="hero ? '' : undefined"
      :aria-expanded="open"
      aria-haspopup="menu"
      class="focus-ring hidden h-[46px] min-w-0 max-w-full items-center gap-0.5 rounded-md pl-0.5 pr-1.5 font-normal text-[#9CAFBF]/60 hover:bg-theme-background-elevated sm:inline-flex"
      :class="{ 'bg-theme-background-elevated': open }"
      :style="{ fontFamily: 'Poppins, sans-serif', fontSize: '38px', lineHeight: '46px' }"
      @pointerdown.stop
      @click="toggle"
    >
      <span class="truncate" :data-vault-suffix="hero ? undefined : ''">/{{ vaultName }}</span>
      <span class="grid size-8 shrink-0 place-items-center"><Icon :icon="tabChevronDown" size="18" /></span>
    </button>
    <button
      type="button"
      data-vault-switcher-phone
      :aria-expanded="open"
      aria-haspopup="menu"
      class="focus-ring inline-flex min-h-9 min-w-0 max-w-full items-center gap-0.5 rounded-md border border-theme-border bg-theme-background pl-2.5 pr-1 text-sm font-medium text-[#9CAFBF]/60 hover:bg-theme-background-elevated sm:hidden"
      :class="{ 'bg-theme-background-elevated': open }"
      @pointerdown.stop
      @click="toggle"
    >
      <span class="truncate">{{ hero ? `/${vaultName}` : vaultName }}</span>
      <span class="grid size-6 shrink-0 place-items-center"><Icon :icon="tabChevronDown" size="16" /></span>
    </button>
    <VaultSwitcherMenu
      v-if="open"
      class="absolute top-full z-30 mt-1.5 max-sm:max-w-[60vw] sm:left-0 sm:col-start-2 sm:row-start-1"
      :class="{ 'max-sm:right-2': hero }"
      :open="open"
      v-bind="menu"
      :on-select="selectVault"
      :on-all-vaults="showAllVaults"
      :on-create-vault="createVault"
      :on-close="close"
    />
  </div>
</template>

<script setup>
import { ref } from "vue";
import { tabChevronDown } from "../icons.js";
import Icon from "./Icon.vue";
import VaultSwitcherMenu from "./VaultSwitcherMenu.vue";

defineProps({
  vaultName: { type: String, required: true },
  hero: Boolean,
  menu: Object,
});
const emit = defineEmits(["select", "all-vaults", "create-vault"]);
const open = ref(false);
let activeTrigger;

function toggle(event) {
  activeTrigger = event.currentTarget;
  open.value = !open.value;
}

function close(restoreFocus = false) {
  open.value = false;
  if (restoreFocus) activeTrigger?.focus();
}

function selectVault(vault) {
  close(true);
  emit("select", vault);
}

function showAllVaults() {
  close(true);
  emit("all-vaults");
}

function createVault() {
  close(true);
  emit("create-vault");
}
</script>
