<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <section
    v-if="open"
    ref="menu"
    role="menu"
    :aria-label="title"
    tabindex="-1"
    class="grid max-h-[min(24rem,70dvh)] w-64 max-w-[calc(100vw-2rem)] gap-0.5 overflow-auto rounded-lg border border-theme-border bg-theme-background p-1.5 shadow-lg dark:bg-theme-background-elevated"
    @keydown.esc.stop.prevent="onClose(true)"
    @keydown.down.prevent="moveFocus(1)"
    @keydown.up.prevent="moveFocus(-1)"
    @keydown.tab="onClose()"
  >
    <h2 role="presentation" class="truncate px-2.5 pb-1 pt-1.5 text-xs font-semibold text-theme-text-very-muted">{{ title }}</h2>
    <button
      v-for="item in items"
      :key="item.id"
      type="button"
      role="menuitem"
      tabindex="-1"
      :disabled="!item.available"
      :aria-current="item.active ? 'true' : undefined"
      class="vault-menu-row focus-ring"
      :class="{ 'bg-theme-background-elevated font-semibold': item.active }"
      @click="onSelect(item)"
    >
      <span class="truncate">{{ item.name }}</span>
      <span class="ml-auto whitespace-nowrap text-xs font-normal text-theme-text-muted">{{ item.statusLabel || item.role }}</span>
      <span class="grid size-5 shrink-0 place-items-center text-theme-brand">
        <Icon v-if="item.active" :icon="tabCheck" size="16" />
      </span>
    </button>
    <div v-if="items.length && (showAllVaults || canCreateVault)" role="separator" class="my-1 border-t border-theme-border" />
    <button v-if="showAllVaults" type="button" role="menuitem" tabindex="-1" class="vault-menu-row focus-ring" @click="onAllVaults">
      <span class="truncate">All vaults</span>
    </button>
    <button v-if="canCreateVault" type="button" role="menuitem" tabindex="-1" class="vault-menu-row focus-ring" @click="onCreateVault">
      <span class="truncate">Create vault</span>
      <span class="grid size-5 shrink-0 place-items-center"><Icon :icon="tabPlus" size="16" /></span>
    </button>
  </section>
</template>

<script setup>
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { tabCheck, tabPlus } from "../icons.js";
import Icon from "./Icon.vue";

const props = defineProps({
  open: Boolean,
  title: { type: String, default: "Switch vault" },
  items: { type: Array, required: true },
  showAllVaults: Boolean,
  canCreateVault: Boolean,
  onSelect: { type: Function, required: true },
  onAllVaults: Function,
  onCreateVault: Function,
  onClose: { type: Function, required: true },
});

const menu = ref(null);

function enabledRows() {
  return Array.from(menu.value?.querySelectorAll("[role=menuitem]:enabled") ?? []);
}

function moveFocus(direction) {
  const rows = enabledRows();
  if (!rows.length) return;
  const current = rows.indexOf(document.activeElement);
  const next = current < 0 ? (direction > 0 ? 0 : rows.length - 1) : (current + direction + rows.length) % rows.length;
  rows[next].focus();
}

function closeOnOutsidePointer(event) {
  if (menu.value && !menu.value.contains(event.target)) props.onClose();
}

watch(menu, element => {
  if (element) (enabledRows()[0] ?? element).focus();
}, { flush: "post" });
onMounted(() => document.addEventListener("pointerdown", closeOnOutsidePointer));
onBeforeUnmount(() => document.removeEventListener("pointerdown", closeOnOutsidePointer));
</script>

<style scoped>
.vault-menu-row {
  @apply flex min-h-10 w-full items-center justify-between gap-2.5 rounded-md px-2.5 py-2 text-left enabled:hover:bg-theme-background-elevated focus-visible:bg-theme-background-elevated disabled:cursor-default disabled:text-theme-text-muted;
}
</style>
