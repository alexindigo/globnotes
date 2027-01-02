<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <!-- It keeps the focus while the review opens, so it is not disabled. -->
  <CustomButton size="settings" type="button" variant="secondary" :label="opening ? 'Opening...' : action.label"
    :aria-label="opening ? `Opening... ${action.target.name}` : action.name" :aria-disabled="opening || undefined" @click="onReview(action.target)" />
</template>
<script setup>
import CustomButton from '../CustomButton.vue';
defineProps({ action:Object, opening:Boolean, onReview:Function });
</script>
