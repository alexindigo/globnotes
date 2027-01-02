<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <SettingRow class="plugin-policy-row" :class="{ 'mb-2': view.help }" :data-plugin-policy="name" :label="label" :help="view.help || undefined" :as="view.canToggle ? 'control' : 'value'" :pin="view.note" short>
    <template #default="{ id, labelledby, describedby }"><Toggle v-if="view.canToggle" :id="id" :aria-labelledby="labelledby" :aria-describedby="describedby" :is-on="view.value" @click="onToggle" /><span v-else class="settings-text">{{ view.value ? 'On' : 'Off' }}</span></template>
  </SettingRow>
  <InventoryRecovery v-if="view.recovery" :recovery="view.recovery" :on-review="onReview" :on-retry="onRetry" :on-discard="onDiscard" />
</template>
<script setup>
import Toggle from '../Toggle.vue';
import InventoryRecovery from './InventoryRecovery.vue';
import SettingRow from './SettingRow.vue';
defineProps({ name:String, label:String, view:{type:Object,required:true}, onToggle:Function, onReview:Function, onRetry:Function, onDiscard:Function });
</script>
