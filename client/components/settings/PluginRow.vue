<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <article ref="root" class="plugin-row" :class="{ 'plugin-row-expanded': row.expanded }" :data-plugin-inventory-id="row.id">
    <SettingRow class="plugin-row-heading" as="value" short truncate-label>
      <template #label>
      <div class="plugin-row-lead">
        <component :is="row.hasServer ? 'button' : 'div'" :type="row.hasServer ? 'button' : undefined" class="plugin-row-disclosure" :class="{ 'focus-ring':row.hasServer }" :id="headerId"
          :aria-expanded="row.hasServer ? row.expanded : undefined" :aria-controls="row.hasServer ? regionId : undefined" :onClick="row.hasServer ? onExpand : undefined">
          <span class="plugin-row-chevron" aria-hidden="true"><svg v-if="row.hasServer" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" :class="{ 'plugin-row-chevron-open':row.expanded }"><path d="m9 5 7 7-7 7" /></svg></span>
          <span class="plugin-row-copy">
            <span class="plugin-row-name-line"><span class="plugin-row-name" :title="row.name" :tabindex="row.hasServer ? undefined : -1">{{ row.name }}</span><span v-if="row.runsInBrowser" class="plugin-row-browser">Runs in browser</span></span>
            <span v-if="row.sourceLine" class="plugin-row-origin">{{ row.sourceLine }}</span>
          </span>
        </component>
        <div v-if="$slots.actions" class="plugin-row-action-lane"><slot name="actions" /></div>
      </div>
      </template>
      <template #default>
      <div class="plugin-row-actions">
        <div class="plugin-row-toggle-lane"><slot name="toggle" /></div>
      </div>
      </template>
    </SettingRow>
    <p v-if="row.attention.length" class="plugin-row-attention"><span v-for="item in row.attention" :key="item.key" :class="{ 'text-theme-danger':item.tone === 'danger', 'text-theme-warning':item.tone === 'warning', 'text-theme-text-muted':item.tone === 'quiet' }">{{ item.text }}</span></p>
    <div v-if="row.offer" class="plugin-row-offer"><span>{{ row.offer.text }}</span><slot name="offer" /></div>
    <p v-for="note in row.sourceNotes" :key="note" class="plugin-row-offer"><span>{{ note }}</span></p>
    <PluginStepNotice class="plugin-row-step" :notice="row.notice" :unknown="row.unknown" :on-check="onCheck" />
    <p v-if="row.toggleNote" class="plugin-row-note">{{ row.toggleNote }}</p>
    <p v-if="row.syncDriver" class="plugin-row-note">Sync driver: reads and writes every file of this vault through the hub</p>
    <div v-if="$slots.recovery" class="plugin-row-recovery"><slot name="recovery" /></div>
    <div v-if="row.expanded" :id="regionId" role="region" :aria-labelledby="headerId" class="plugin-row-body"><slot /></div>
  </article>
</template>
<script setup>
import { ref } from 'vue';
import { createUuid } from '../../../shared/uuid.ts';
import PluginStepNotice from './PluginStepNotice.vue';
import SettingRow from './SettingRow.vue';
defineProps({ row:Object, onExpand:Function, onCheck:Function });
const root = ref(null);
/** The row's own button or switch, else its name. */
function focus() {
  (root.value.querySelector('.plugin-row-step button, .plugin-row-offer button, .plugin-row-toggle-lane button') ?? root.value.querySelector('button.plugin-row-disclosure, .plugin-row-name')).focus();
}
defineExpose({ focus });
const identity = createUuid(), headerId = `plugin-heading-${identity}`, regionId = `plugin-region-${identity}`;
</script>
<style scoped>
.plugin-row { --plugin-row-line:28px; container-type:inline-size; display:grid; grid-template-columns:16px minmax(0,1fr); column-gap:0.5rem; border-top:1px solid rgb(var(--theme-border)); min-width:0; font-size:14px; }
.plugin-row-expanded { background:rgb(var(--theme-background-elevated)); }
.plugin-row-heading { grid-column:1 / -1; gap:0.5rem; padding-block:0.75rem; }
.plugin-row-lead { display:flex; flex:1; align-items:center; justify-content:space-between; column-gap:1rem; min-width:0; }
/* SettingRow clips its label content; here only the name is clipped, so focus rings stay whole. */
.plugin-row .plugin-row-heading .plugin-row-lead { overflow:visible; }
.plugin-row-disclosure { display:grid; grid-template-columns:16px minmax(0,1fr); align-items:start; text-align:left; gap:0.5rem; min-width:0; }
.plugin-row-chevron { display:flex; align-items:center; height:var(--plugin-row-line); color:rgb(var(--theme-text)); }
.plugin-row-chevron-open { transform:rotate(90deg); }
.plugin-row-copy { display:flex; min-width:0; flex-direction:column; }
.plugin-row-name-line { display:flex; align-items:center; min-width:0; line-height:var(--plugin-row-line); }
.plugin-row-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; color:rgb(var(--theme-text)); }
.plugin-row-browser { margin-inline-start:0.5rem; font-size:13px; color:rgb(var(--theme-text-muted)); }
.plugin-row-attention { display:flex; flex-wrap:wrap; gap:0.25rem 1rem; font-size:13px; }
.plugin-row-note { font-size:13px; color:rgb(var(--theme-text-muted)); }
.plugin-row-origin { font-size:13px; line-height:19.5px; color:rgb(var(--theme-text-muted)); }
.plugin-row-offer { grid-column:2; display:flex; align-items:center; justify-content:space-between; gap:0.5rem 1rem; min-width:0; padding-block-end:0.75rem; font-size:13px; line-height:19.5px; }
.plugin-row-offer > :first-child { min-width:0; max-width:65ch; }
.plugin-row-offer > button { flex-shrink:0; }
.plugin-row-step { grid-column:2; }
.plugin-row-actions { display:flex; align-items:center; justify-content:flex-end; flex-wrap:nowrap; min-width:0; min-height:var(--plugin-row-line); }
.plugin-row-action-lane, .plugin-row-toggle-lane { display:flex; align-items:center; min-height:var(--plugin-row-line); }
.plugin-row-action-lane { flex-shrink:0; min-width:0; white-space:normal; }
.plugin-row-toggle-lane { flex-shrink:0; }
.plugin-row-body, .plugin-row-note, .plugin-row-recovery, .plugin-row-attention { grid-column:1 / -1; min-width:0; }
.plugin-row-body { padding-block-end:1.5rem; }
.plugin-row-note { padding-block-end:0.5rem; }
/* The longest built-in name line ("Autosave timer" with "Runs in browser"), Open settings
   and the switch fit one line from here up. In a narrower row the name line keeps only the
   switch: Open settings, and the browser label when needed, go below, under the name. */
@container (max-width:27.5rem) {
  /* One line is as tall as the switch, so the name and the switch share its centre. */
  .plugin-row-heading { --plugin-row-line:calc(1em + 1rem); align-items:stretch; }
  .plugin-row-lead { display:grid; grid-template-columns:16px minmax(0,1fr); gap:0.5rem; }
  .plugin-row-disclosure { grid-column:1 / -1; justify-self:start; max-width:100%; }
  .plugin-row-action-lane { grid-column:2; }
  .plugin-row-name-line { flex-wrap:wrap; column-gap:0.5rem; }
  .plugin-row-browser { margin-inline-start:0; }
  .plugin-row-actions { align-self:start; }
  .plugin-row-offer { flex-direction:column; align-items:flex-start; }
}
</style>
