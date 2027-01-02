<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <IdentityDialog open :title="view.title" :cancel="onCancel" :locked="view.sending">
    <p v-if="view.note" ref="note" role="alert" tabindex="-1" :class="view.ended ? 'text-theme-danger' : 'text-theme-warning'" data-plugin-review-note>{{ view.note.text }}</p>
    <div ref="about" tabindex="-1" class="review-about">
      <p class="font-semibold">{{ view.name }}</p>
      <p class="settings-help text-theme-text-muted">{{ view.origin }}</p>
      <p v-if="view.about" class="mt-2">{{ view.about }}</p>
    </div>
    <SettingsSection v-for="group in view.groups" :key="group.title" :title="group.title" :tone="group.tone">
      <ul class="review-list">
        <li v-for="item in group.items" :key="item.text">
          <span>{{ item.text }}</span>
          <label v-if="item.tick" class="review-allow"><input type="checkbox" :checked="item.tick.on" :disabled="item.tick.disabled || locked || view.ended" :aria-label="`${item.tick.label}, ${item.text}`" :aria-describedby="`${identity}-${item.tick.key}`" :data-plugin-review-tick="item.tick.key" class="focus-ring accent-theme-brand" @change="onTick(item.tick.key)"><span aria-hidden="true">{{ item.tick.label }}</span></label>
          <span v-if="item.detail" :id="item.tick && `${identity}-${item.tick.key}`" class="settings-help text-theme-text-muted">{{ item.detail }}</span>
        </li>
      </ul>
    </SettingsSection>
    <p>{{ view.end }}</p>
    <p class="sr-only" role="status">{{ view.sending ? view.busy : view.rereading ? 'Opening...' : '' }}</p>
    <SettingsActions><template #end>
      <CustomButton v-if="view.ended" size="settings" type="button" label="Close" variant="secondary" wrap-label @click="onCancel" />
      <template v-else>
        <CustomButton size="settings" type="button" :label="view.cancel" variant="secondary" wrap-label :disabled="view.sending" @click="onCancel" />
        <CustomButton size="settings" type="button" :label="view.sending ? view.busy : view.confirm" variant="cta" wrap-label :disabled="locked" data-plugin-review-confirm @click="onConfirm" />
      </template>
    </template></SettingsActions>
  </IdentityDialog>
</template>
<script setup>
import { computed, nextTick, ref, watch } from 'vue';
import { createUuid } from '../../shared/uuid.ts';
import CustomButton from './CustomButton.vue';
import IdentityDialog from './IdentityDialog.vue';
import SettingsActions from './SettingsActions.vue';
import SettingsSection from './settings/SettingsSection.vue';
const props = defineProps({ view:Object, onTick:Function, onConfirm:Function, onCancel:Function });
const identity = `plugin-review-${createUuid()}`, note = ref(null), about = ref(null);
const locked = computed(() => props.view.sending || props.view.rereading);
// The pressed button is disabled now; the focus stays inside the dialog.
watch(() => props.view.sending, sending => { if (sending) about.value.focus(); }, { flush:'post' });
watch(() => props.view.note, async shown => { if (!shown) return; await nextTick(); note.value?.focus(); }, { flush:'post', immediate:true });
</script>
<style scoped>
.review-list { display:flex; flex-direction:column; gap:0.5rem; list-style:disc; padding-inline-start:1.125rem; overflow-wrap:anywhere; }
.review-list li > * { display:block; }
.review-list .review-allow { display:flex; align-items:center; gap:0.5rem; margin-block:0.25rem; width:fit-content; }
.review-about:focus, [data-plugin-review-note]:focus { outline:none; }
</style>
