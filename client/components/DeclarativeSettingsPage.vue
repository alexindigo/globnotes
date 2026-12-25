<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <div class="flex min-w-0 flex-col gap-4" data-declarative-settings>
    <p v-if="snapshot.blockingText" class="settings-help text-theme-warning" role="note">{{ snapshot.blockingText }}</p>
    <div v-if="snapshot.recovery.visible" class="flex min-w-0 flex-col gap-2 settings-help" data-declarative-recovery>
      <template v-if="snapshot.status === 'conflict'">
        <p class="text-theme-warning">These settings changed elsewhere. Your edits are kept.</p>
        <SettingsActions><template #start><CustomButton size="settings" type="button" label="Reload (discards your edits)…" variant="danger" wrap-label @click="$emit('reload')" /></template><CustomButton size="settings" type="button" label="Keep editing" variant="secondary" wrap-label @click="fieldStart?.focus()" /></SettingsActions>
      </template>
      <template v-else-if="snapshot.status === 'error'">
        <p class="text-theme-danger" role="alert">{{ snapshot.message }} Your edit is kept.</p>
        <SettingsActions><CustomButton size="settings" v-if="snapshot.canRetry || snapshot.recovery.checking" type="button" :disabled="snapshot.recovery.checking" :label="snapshot.recovery.label" variant="secondary" wrap-label @click="$emit('retry')" /></SettingsActions>
      </template>
      <p v-if="!snapshot.available" role="status" class="text-theme-warning">This page is unavailable. Your draft is retained for recovery.</p>
      <p v-if="snapshot.changedDescriptor" role="status" class="text-theme-warning">The page definition changed. Your original draft is retained; discard explicitly to load the new definition.</p>
      <pre v-if="!snapshot.available || snapshot.changedDescriptor" tabindex="0" class="focus-ring">{{ snapshot.retainedText }}</pre>
    </div>
    <div ref="fieldStart" tabindex="-1" class="flex flex-col gap-8">
      <SettingsSection v-for="group in snapshot.fieldGroups" :key="group.id" :title="group.label" :tone="group.tone" :help-paragraphs="group.descriptionParagraphs">
        <div v-for="field in group.fields" :key="field.key">
          <p v-if="snapshot.fieldViews[field.key]?.recovered" class="settings-help">Current saved value: <code>{{ snapshot.fieldViews[field.key].currentValue }}</code></p>
          <SettingsField :field="field" v-bind="snapshot.fieldViews[field.key]" :on-browse="onBrowse"
            @edit="$emit('edit',$event)" @commit="$emit('commit',$event)" />
        </div>
      </SettingsSection>
    </div>
    <SettingsActions v-if="snapshot.recoverySave">
      <CustomButton size="settings" type="button" label="Save recovered edits" variant="cta" :disabled="!snapshot.canSave || snapshot.pending || !snapshot.writable" @click="$emit('commit')" />
    </SettingsActions>
  </div>
</template>
<script setup>
import { ref } from 'vue';
import SettingsField from './SettingsField.vue';
import SettingsSection from './settings/SettingsSection.vue';
import SettingsActions from './SettingsActions.vue';
import CustomButton from './CustomButton.vue';
defineProps({ page:{type:Object, required:true}, snapshot:{type:Object, required:true}, onBrowse:Function });
defineEmits(['edit','commit','reload','retry']);
const fieldStart = ref(null);
</script>
