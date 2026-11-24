<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <SettingsField :id="id" class="access-level-field" :field="{ key: id, label, description: help, emphasized, paired: true, type: 'select', options }" :value="value" :readonly="readonly" retain-control @edit="$emit('change', $event.raw)" />
</template>
<script setup>
import SettingsField from '../SettingsField.vue';
defineProps({ id: String, label: String, help: String, emphasized: Boolean, options: Array, value: String, readonly: Boolean });
defineEmits(['change']);
</script>
<style scoped>
.access-level-field { --settings-select-width: 10rem; }
</style>
