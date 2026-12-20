<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <nav class="settings-nav" aria-label="Settings pages">
    <div v-if="attentionItems.length" class="settings-nav-group" data-settings-attention>
      <h3 class="attention-heading">Needs attention ({{ attentionItems.length }})</h3>
      <button v-for="item in attentionItems" :key="item.id" type="button" class="focus-ring attention-entry" :data-attention-id="item.id" @click="item.open()"><span aria-hidden="true">●</span> {{ item.label }}</button>
    </div>
    <div v-for="group in groups" :key="group.id" class="settings-nav-group">
      <h3>{{ group.label }}</h3>
      <template v-if="group.id === 'vault'">
        <div v-if="vaultScope?.showSelector" class="relative mx-3 mb-1.5">
          <button
            data-settings-vault-scope
            type="button"
            class="vault-trigger focus-ring"
            aria-haspopup="menu"
            :aria-expanded="vaultMenuOpen"
            @pointerdown.stop
            @click="toggleVaultMenu"
          >
            <span class="truncate">{{ vaultScope.vaultName }}</span>
            <span class="grid size-7 shrink-0 place-items-center"><Icon :icon="tabChevronDown" size="16" /></span>
          </button>
          <VaultSwitcherMenu
            v-if="vaultMenuOpen"
            class="mt-1.5 !w-full sm:absolute sm:top-full sm:z-10"
            :open="vaultMenuOpen"
            v-bind="vaultScope.menu"
            :on-select="selectVault"
            :on-close="closeVaultMenu"
          />
        </div>
        <p v-else-if="vaultScope?.vaultName" class="px-4 pb-1 text-xs text-theme-text-very-muted truncate" data-settings-vault-label>{{ vaultScope.vaultName }}</p>
      </template>
      <button v-for="page in group.pages" :key="page.id" type="button" class="focus-ring"
        :aria-current="page.active ? 'page' : undefined" :data-settings-nav-id="page.id" @click="onSelect(page.target)">
        {{ page.label }}
      </button>
      <button v-if="group.id === 'account' && canCreateVault" type="button" class="focus-ring"
        data-settings-action="create-vault" @click="onCreateVault()">
        Create vault
      </button>
    </div>
  </nav>
</template>
<script setup>
import { ref, watch } from "vue";
import { tabChevronDown } from "../../icons.js";
import Icon from "../Icon.vue";
import VaultSwitcherMenu from "../VaultSwitcherMenu.vue";

const props = defineProps({ groups: Array, onSelect: Function, canCreateVault: Boolean, onCreateVault: Function,
  vaultScope: Object, onSelectVault: Function, attentionItems:{type:Array,default:()=>[]} });
const vaultMenuOpen = ref(false);
let vaultTrigger;

function toggleVaultMenu(event) {
  vaultTrigger = event.currentTarget;
  vaultMenuOpen.value = !vaultMenuOpen.value;
}

function closeVaultMenu(restoreFocus = false) {
  vaultMenuOpen.value = false;
  if (restoreFocus) vaultTrigger?.focus();
}

function dismissVaultMenuOnKey(event) {
  if (!vaultMenuOpen.value || (event.key !== "Escape" && event.key !== "Tab")) return false;
  // With Tab, the trigger is the starting point for normal focus traversal.
  closeVaultMenu(true);
  return true;
}

function selectVault(vault) {
  closeVaultMenu(true);
  props.onSelectVault?.(vault);
}

watch(() => props.vaultScope?.showSelector, () => closeVaultMenu());
defineExpose({ dismissVaultMenuOnKey });
</script>
<style scoped>
.settings-nav { flex-shrink:0; width:13rem; min-width:0; overflow-y:auto; padding:1rem 0; border-right:1px solid rgb(var(--theme-border)); }
.settings-nav-group + .settings-nav-group { margin-top:1rem; }
h3 { padding:0.25rem var(--settings-inline-inset,1rem); font-size:12px; font-weight:600; color:rgb(var(--theme-text-very-muted)); }
button { --focus-ring-offset:-4px; display:block; width:100%; padding:0.5rem var(--settings-inline-inset,1rem); text-align:left; font-size:14px; color:rgb(var(--theme-text)); overflow-wrap:anywhere; }
.attention-heading { color:rgb(var(--theme-text)); }
.attention-entry, .attention-entry:hover { color:rgb(var(--theme-warning)); }
button:hover { color:rgb(var(--theme-brand)); }
button[aria-current] { color:rgb(var(--theme-text)); background:rgb(var(--theme-background-elevated)); box-shadow:inset 2px 0 rgb(var(--theme-brand)); }
.vault-trigger { @apply flex h-9 min-w-0 items-center justify-between gap-1.5 rounded-md border border-theme-border py-0 pl-2.5 pr-[3px]; }
@media(max-width:639px) { .settings-nav { width:100%; max-height:9rem; border-right:0; border-bottom:1px solid rgb(var(--theme-border)); padding:0.5rem 0; } }
</style>
