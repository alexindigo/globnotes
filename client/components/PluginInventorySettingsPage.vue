<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <section class="plugin-inventory flex min-w-0 flex-col gap-4" data-plugin-inventory>
    <PluginTrustNotice />
    <p v-if="sources?.restart" role="alert" class="settings-help text-theme-danger" data-plugin-sources-restart>{{ sources.restart }}</p>
    <PluginStepNotice v-if="stepNotice" ref="pageNotice" :notice="stepNotice.notice" :unknown="stepNotice.unknown" :on-check="onVersionCheck" />
    <SettingRow class="plugin-policy-row" :class="{ 'mb-2': autoEnable.help }" label="Turn on new plugins automatically" :help="autoEnable.help || undefined" :as="autoEnable.canToggle ? 'control' : 'value'" :pin="autoEnable.note" short>
      <template #default="{ id, labelledby, describedby }"><Toggle v-if="autoEnable.canToggle" :id="id" :aria-labelledby="labelledby" :aria-describedby="describedby" :is-on="autoEnable.value" @click="onAutoEnable" /><span v-else class="settings-text">{{ autoEnable.value ? 'On' : 'Off' }}</span></template>
    </SettingRow>
    <InventoryRecovery v-if="autoEnable.recovery" :recovery="autoEnable.recovery" :on-review="onPolicyReview" :on-retry="onPolicyRetry" :on-discard="onPolicyDiscard" />
    <PluginSourcesRow v-if="sources" :text="sources.text" />
    <p class="sr-only" role="status" data-plugin-opening>{{ rows.some(row => row.opening) ? 'Opening...' : '' }}</p>
    <SettingsSection v-for="group in groups" :key="group.id" :title="group.title" :class="{ 'mt-4': group.title }" :data-plugin-group="group.id"><div>
      <PluginRow v-for="row in group.rows" :key="row.id" :ref="element=>{ rowViews[row.id] = element; }" :row="row" :on-expand="()=>onExpansion(row.id)" :on-check="onVersionCheck">
        <template v-if="row.pages.length" #actions>
          <CustomButton size="settings" type="button" label="Open settings" variant="secondary" :aria-label="row.openSettingsLabel" wrap-label :data-settings-page-id="row.pages[0].id" @click="onOpenPage(row.pages[0].id)" />
        </template>
        <template #offer>
          <CustomButton v-if="row.offer?.update" v-bind="offerButton(row, row.offer.update)" @click="onVersionReview(row.offer.update.target)" />
        </template>
        <template #toggle>
          <CustomButton v-if="row.offer?.turnOn" v-bind="offerButton(row, row.offer.turnOn)" @click="onVersionReview(row.offer.turnOn.target)" />
          <Toggle v-else-if="row.canToggle" :is-on="row.enabled" :aria-label="`Enable ${row.name}`" @click="onEnabled(row.id)" />
          <span v-else-if="!row.unknown" class="settings-text">{{ row.enabled ? 'On' : 'Off' }}</span>
        </template>
        <PluginPermissions :view="row.permission" :on-master="onMaster" :on-host="onHost" :on-review="onReview" :on-retry="onRetry" :on-discard="onDiscard" />
        <template #recovery><InventoryRecovery v-if="row.recovery" :recovery="row.recovery" :on-review="onPolicyReview" :on-retry="onPolicyRetry" :on-discard="onPolicyDiscard" /></template>
      </PluginRow>
    </div></SettingsSection>
  </section>
</template>
<script setup>
import { computed, nextTick, ref, watch } from 'vue';
import Toggle from './Toggle.vue';
import CustomButton from './CustomButton.vue';
import InventoryRecovery from './settings/InventoryRecovery.vue';
import PluginTrustNotice from './PluginTrustNotice.vue';
import SettingRow from './settings/SettingRow.vue';
import SettingsSection from './settings/SettingsSection.vue';
import PluginSourcesRow from './settings/PluginSourcesRow.vue';
import PluginStepNotice from './settings/PluginStepNotice.vue';
import PluginRow from './settings/PluginRow.vue';
import PluginPermissions from './settings/PluginPermissions.vue';
const props = defineProps({ groups:{type:Array,default:()=>[]}, autoEnable:{type:Object,default:()=>({})},
  sources:Object, stepNotice:Object, reviewing:String, onVersionReview:Function, onVersionCheck:Function,
  onOpenPage:Function, onAutoEnable:Function, onEnabled:Function, onExpansion:Function,
  onPolicyReview:Function, onPolicyRetry:Function, onPolicyDiscard:Function,
  onMaster:Function, onHost:Function, onReview:Function, onRetry:Function, onDiscard:Function });
const rows = computed(() => props.groups.flatMap(group => group.rows));
const rowViews = {}, pageNotice = ref(null);
// The pressed button keeps the focus while the review opens, so it is not disabled.
const offerButton = (row, { label, name }) => ({ size:'settings', type:'button', variant:'secondary',
  label:row.opening ? 'Opening...' : label, 'aria-label':row.opening ? `Opening... ${row.name}` : name, 'aria-disabled':row.opening || undefined });
/** The plugin whose step ended or is unknown now: its button may be gone. */
const ended = computed(() => props.reviewing ? null : rows.value.find(row => row.unknown || row.notice)?.id ?? (props.stepNotice ? '' : null));
watch([() => props.reviewing, ended], async ([reviewing]) => {
  if (reviewing || ended.value === null) return;
  // The dialog first gives the focus back to the pressed button, if it is still there.
  await nextTick(); await nextTick();
  if (document.activeElement && document.activeElement !== document.body) return;
  (rowViews[ended.value] ?? pageNotice.value)?.focus();
}, { flush:'post' });
</script>
