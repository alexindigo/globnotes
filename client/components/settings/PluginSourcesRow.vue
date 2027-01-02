<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <div class="plugin-sources" data-plugin-sources>
    <SettingRow label="Plugin sources" as="value" short :help="view.text">
      <div v-if="view.canRead" class="source-actions">
        <CustomButton size="settings" type="button" label="Check for updates" variant="secondary" wrap-label :aria-disabled="view.checking || undefined" @click="onCheck()" />
        <CustomButton ref="browse" size="settings" type="button" label="Browse" variant="secondary" aria-label="Browse plugins" wrap-label @click="onBrowse()" />
      </div>
    </SettingRow>
    <p v-for="check in view.checks" :key="check.id" class="settings-help text-theme-text-muted source-result" :data-plugin-source-check="check.id">{{ check.text }}</p>
    <!-- There before its text, so that screen readers say it. -->
    <p role="status" class="settings-help" :class="{ 'source-result': view.result }">{{ view.result }}</p>
    <p v-for="failure in view.failures" :key="failure.id" role="alert" class="settings-help text-theme-danger source-result">{{ failure.text }}</p>
  </div>
</template>
<script setup>
import { ref } from 'vue';
import CustomButton from '../CustomButton.vue';
import SettingRow from './SettingRow.vue';
defineProps({ view:Object, onCheck:Function, onBrowse:Function });
const browse = ref(null);
defineExpose({ focusBrowse:() => browse.value?.$el.focus() });
</script>
<style scoped>
.source-actions { display:flex; flex-wrap:wrap; gap:0.5rem; }
.source-result { margin-block-start:0.5rem; max-width:65ch; }
</style>
