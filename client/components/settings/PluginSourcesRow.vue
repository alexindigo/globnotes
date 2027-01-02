<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <SettingRow label="Plugin sources" as="value" short :help="text" data-plugin-sources />
</template>
<script setup>
import SettingRow from './SettingRow.vue';
defineProps({ text:String });
</script>
