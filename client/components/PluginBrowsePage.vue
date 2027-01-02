<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <SettingsPage title="Browse plugins" description="A plugin you install stays off until you turn it on." focus-title data-plugin-browse>
    <template #action><CustomButton size="settings" type="button" label="Back to Plugins" variant="secondary" @click="onBack()" /></template>
    <p v-if="restart" role="alert" class="settings-help text-theme-danger" data-plugin-sources-restart>{{ restart }}</p>
    <PluginStepNotice v-if="stepNotice" ref="pageNotice" :notice="stepNotice.notice" :unknown="stepNotice.unknown" :on-check="onVersionCheck" />
    <p class="sr-only" role="status">{{ rows.some(row => row.opening) ? 'Opening...' : '' }}</p>
    <SettingsSection v-for="section in sections" :key="section.id" :ref="view=>{ sectionViews[section.id] = view; }" tabindex="-1" :title="section.name" :data-plugin-source="section.id">
      <div>
        <p role="status" :class="{ 'browse-row browse-muted':section.status }">{{ section.status }}</p>
        <div v-if="section.failure" class="browse-row">
          <div class="browse-text browse-copy">
            <p role="alert" class="text-theme-danger">{{ section.failure }}</p>
            <p class="browse-muted">Plugins already installed from it keep working.</p>
          </div>
          <CustomButton size="settings" type="button" label="Retry" variant="secondary" :aria-label="section.retryName" @click="retry(section.id)" />
        </div>
        <article v-for="row in section.rows" :key="row.id" :ref="element=>{ rowViews[`${section.id}/${row.id}`] = element; }" class="browse-row" :data-plugin-browse-id="row.id">
          <div class="browse-text">
            <div class="browse-copy">
              <h4 tabindex="-1">{{ row.name }}</h4>
              <p class="browse-muted">{{ row.line }}</p>
              <p>{{ row.description }}</p>
              <p v-if="row.note" class="browse-muted">{{ row.note }}</p>
              <p v-if="row.problem" class="text-theme-warning">{{ row.problem }}</p>
            </div>
            <PluginStepNotice class="browse-step" :notice="row.notice" :unknown="row.unknown" :on-check="onVersionCheck" />
          </div>
          <PluginOfferButton v-if="row.action" :action="row.action" :opening="row.opening" :on-review="onVersionReview" />
          <span v-else-if="row.status" class="settings-text">{{ row.status }}</span>
        </article>
      </div>
    </SettingsSection>
  </SettingsPage>
</template>
<script setup>
import { computed, nextTick, ref } from 'vue';
import { useStepFocus } from './pluginStepFocus.js';
import CustomButton from './CustomButton.vue';
import PluginOfferButton from './settings/PluginOfferButton.vue';
import PluginStepNotice from './settings/PluginStepNotice.vue';
import SettingsPage from './settings/SettingsPage.vue';
import SettingsSection from './settings/SettingsSection.vue';
const props = defineProps({ sections:{type:Array,default:()=>[]}, restart:String, stepNotice:Object, reviewing:String,
  onBack:Function, onRetry:Function, onVersionReview:Function, onVersionCheck:Function });
// Two sources can have the same plugin.
const rows = computed(() => props.sections.flatMap(section => section.rows.map(row => ({ ...row, id:`${section.id}/${row.id}` }))));
const rowViews = {}, sectionViews = {}, pageNotice = ref(null);
useStepFocus({ reviewing:() => props.reviewing, rows:() => rows.value, stepNotice:() => props.stepNotice, focusNotice:() => pageNotice.value?.focus(),
  focusRow:id => (rowViews[id]?.querySelector('[data-plugin-step-notice] button') ?? rowViews[id]?.querySelector('button, h4'))?.focus() });
/** The button goes while the source is read again; the focus stays in its section. */
async function retry(id) { props.onRetry(id); await nextTick(); sectionViews[id]?.$el.focus(); }
</script>
<style scoped>
.browse-row { display:flex; align-items:center; justify-content:space-between; gap:1rem; padding-block:0.75rem; border-top:1px solid rgb(var(--theme-border)); font-size:13px; line-height:19.5px; }
.browse-copy { display:flex; flex-direction:column; gap:0.125rem; }
.browse-text { flex:1; min-width:0; max-width:65ch; }
.browse-row > :last-child:not(.browse-text) { flex-shrink:0; }
h4 { font-size:14px; line-height:21px; font-weight:600; }
.browse-muted { color:rgb(var(--theme-text-muted)); }
.browse-step { padding-block-end:0; }
.browse-step.plugin-step-notice-shown { margin-block-start:0.125rem; }
/* As in the plugin rows: in a narrow pane the button goes below the text. */
@media (max-width:639px) { .browse-row { flex-direction:column; align-items:flex-start; } .browse-text { flex:none; max-width:100%; } }
</style>
