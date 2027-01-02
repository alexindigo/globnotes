<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <div ref="root" class="plugin-step-notice" :class="{ 'plugin-step-notice-shown': notice || unknown }" tabindex="-1" data-plugin-step-notice>
    <!-- There before its text, so that screen readers say it. -->
    <p role="status">{{ notice?.tone === 'status' ? notice.text : '' }}</p>
    <p v-if="notice?.tone === 'alert'" role="alert" class="text-theme-danger">{{ notice.text }}</p>
    <template v-if="unknown">
      <p role="alert" class="text-theme-warning">{{ unknown.text }}</p>
      <CustomButton size="settings" type="button" :label="unknown.checking ? 'Checking...' : 'Check current status'" :aria-disabled="unknown.checking || undefined" variant="secondary" wrap-label @click="onCheck()" />
    </template>
  </div>
</template>
<script setup>
import { ref } from 'vue';
import CustomButton from '../CustomButton.vue';
defineProps({ notice:Object, unknown:Object, onCheck:Function });
const root = ref(null);
defineExpose({ focus:() => (root.value.querySelector('button') ?? root.value).focus() });
</script>
<style scoped>
.plugin-step-notice { display:flex; flex-direction:column; align-items:flex-start; min-width:0; font-size:13px; line-height:19.5px; }
.plugin-step-notice > p { max-width:65ch; }
.plugin-step-notice > button { margin-block-start:0.5rem; }
.plugin-step-notice-shown { padding-block-end:0.75rem; }
</style>
