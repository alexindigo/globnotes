<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <div data-plugin-sources>
    <SettingRow label="Plugin sources" as="value" short :help="view.text" />
    <p v-for="check in view.checks" :key="check.id" class="settings-help text-theme-text-muted source-check" :data-plugin-source-check="check.id">{{ check.text }}</p>
  </div>
</template>
<script setup>
import SettingRow from './SettingRow.vue';
defineProps({ view:Object });
</script>
<style scoped>
.source-check { margin-block-start:0.5rem; max-width:65ch; }
</style>
