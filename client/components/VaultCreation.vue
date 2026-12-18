<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <div class="pointer-events-none fixed inset-0 z-50 flex items-end justify-end p-5">
    <div :class="{ 'pointer-events-auto flex w-full max-w-96 items-start justify-between gap-3 rounded-lg border border-l-2 border-theme-border border-l-theme-success bg-theme-background px-3 py-2 shadow-md dark:bg-theme-background-elevated': showOpeningNotice }">
      <!-- The handoff replaces the dialog, so its notice has a live region of its own. -->
      <div role="status" aria-atomic="true">
        <template v-if="showOpeningNotice">
          <strong class="font-semibold">{{ presentation.title }}</strong>
          <p>{{ presentation.opening }}</p>
        </template>
      </div>
      <CustomButton
        v-if="showOpeningNotice"
        type="button" variant="text" text-tone="normal" :icon-path="tabClose"
        title="Dismiss notice" aria-label="Dismiss notice" @click="dismissOpeningNotice"
      />
    </div>
  </div>
  <IdentityDialog
    :open="open && !presentation.opening" :title="presentation.title" :locked="presentation.locked" :cancel="handleCancel"
  >
    <form v-if="presentation.showForm" class="flex min-w-0 flex-col gap-4 sm:gap-6" @submit.prevent="controller.submit()">
      <SettingRow label="Vault name">
        <template #default="{ id }">
          <div class="flex min-w-0 flex-col gap-2">
            <TextInput
              :id="id" ref="nameInput" variant="field" :model-value="state.name" :disabled="!state.editable"
              :invalid="presentation.nameInvalid" :aria-describedby="`${id}-rules`"
              autocomplete="off" spellcheck="false" autocapitalize="none"
              @update:model-value="controller.setName($event)"
            />
            <ul :id="`${id}-rules`" class="flex flex-col gap-1 settings-help">
              <li
                v-for="rule in presentation.ruleLines" :key="rule.text"
                class="flex items-start gap-1.5" :class="{ 'text-theme-danger': rule.status === 'broken' }"
                :data-rule-status="rule.status"
              >
                <span class="grid h-5 w-4 shrink-0 place-items-center">
                  <Icon v-if="rule.status === 'ok'" :icon="tabCheck" size="16" class="text-theme-success" />
                  <Icon v-else-if="rule.status === 'broken'" :icon="tabAlertCircle" size="16" />
                </span>
                <span>{{ rule.text }}</span>
              </li>
            </ul>
          </div>
        </template>
      </SettingRow>
      <AccessLevelField
        :id="accessId"
        class="!flex flex-col !items-stretch gap-y-2 sm:!grid sm:!items-center"
        label="Everybody else" emphasized :help="presentation.everybodyElseHelp"
        :options="presentation.everybodyElseOptions" :value="state.everybodyElse" :readonly="!state.editable"
        @change="controller.setEverybodyElse($event)"
      />
      <p>{{ presentation.adminNote }}</p>
      <p v-if="presentation.formError" class="text-theme-danger" role="alert">{{ presentation.formError }}</p>
      <footer class="flex flex-wrap justify-end gap-4">
        <CustomButton type="button" size="settings" variant="secondary" label="Cancel" :disabled="presentation.locked" @click="handleCancel" />
        <CustomButton type="submit" size="settings" variant="cta" label="Create" :disabled="!state.canSubmit" />
      </footer>
    </form>
    <template v-else>
      <div role="status" aria-atomic="true" class="flex min-w-0 flex-col gap-4 sm:gap-6">
        <div
          v-if="presentation.messages.length"
          :role="presentation.isRefusal ? 'alert' : undefined"
          class="flex min-w-0 flex-col gap-3 break-words"
        >
          <p v-for="message in presentation.messages" :key="message">{{ message }}</p>
        </div>
        <dl v-if="presentation.showSummary" class="divide-y divide-theme-border border-y border-theme-border">
          <div class="flex min-w-0 items-baseline justify-between gap-4 py-3">
            <dt class="shrink-0">Vault name</dt>
            <dd class="min-w-0 break-all text-right font-semibold">{{ state.name }}</dd>
          </div>
          <div class="flex min-w-0 items-baseline justify-between gap-4 py-3">
            <dt class="shrink-0">Everybody else</dt>
            <dd class="font-semibold">{{ presentation.everybodyElseLabel }}</dd>
          </div>
        </dl>
        <p v-if="presentation.pending" class="flex min-h-11 items-center gap-2">
          <Icon :icon="tabLoader2" size="16" class="motion-safe:animate-spin" />
          {{ presentation.pending }}
        </p>
        <p v-if="presentation.afterSummary">{{ presentation.afterSummary }}</p>
      </div>
      <footer
        v-if="presentation.chooseAnotherName || presentation.adopt || presentation.done || presentation.openCreated ||
          presentation.review || presentation.retry || presentation.inspectAgain"
        class="flex flex-wrap justify-end gap-4"
      >
        <CustomButton
          v-if="presentation.chooseAnotherName" type="button" size="settings" variant="secondary"
          label="Choose another name" @click="chooseAnotherName"
        />
        <CustomButton
          v-if="presentation.adopt" type="button" size="settings" variant="cta"
          label="Adopt existing folder" @click="controller.adopt(state.adoption)"
        />
        <CustomButton v-if="presentation.done" type="button" size="settings" variant="secondary" label="Done" @click="handleCancel" />
        <CustomButton v-if="presentation.openCreated" type="button" size="settings" variant="cta" label="Open vault" @click="controller.openCreated()" />
        <CustomButton v-if="presentation.retry" type="button" size="settings" variant="secondary" label="Retry same request" @click="controller.retry()" />
        <CustomButton
          v-if="presentation.inspectAgain" type="button" size="settings" variant="secondary"
          label="Try original create again" @click="controller.inspectAgain()"
        />
        <CustomButton v-if="presentation.review" type="button" size="settings" variant="cta" label="Check status" @click="controller.review()" />
      </footer>
    </template>
  </IdentityDialog>
</template>

<script setup>
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import { createUuid } from "../../shared/uuid.ts";
import { tabAlertCircle, tabCheck, tabClose, tabLoader2 } from "../icons.js";
import { vaultCreationPresentation } from "../vaultCreationState.js";
import CustomButton from "./CustomButton.vue";
import Icon from "./Icon.vue";
import IdentityDialog from "./IdentityDialog.vue";
import TextInput from "./TextInput.vue";
import AccessLevelField from "./settings/AccessLevelField.vue";
import SettingRow from "./settings/SettingRow.vue";

const props = defineProps({
  open: { type: Boolean, required: true },
  controller: { type: Object, required: true },
  onClose: { type: Function, required: true },
});

const state = shallowRef();
const presentation = computed(() => vaultCreationPresentation(state.value));
const nameInput = ref();
const accessId = `vault-creation-access-${createUuid()}`;
const openingNoticeDismissed = ref(false);
const showOpeningNotice = computed(() => props.open && Boolean(presentation.value.opening) && !openingNoticeDismissed.value);

watch(() => props.controller, (controller, _, onCleanup) => {
  state.value = controller.snapshot();
  onCleanup(controller.subscribe(next => { state.value = next; }));
}, { immediate: true });

watch(() => presentation.value.opening, () => { openingNoticeDismissed.value = false; });

function dismissOpeningNotice() {
  openingNoticeDismissed.value = true;
}

function chooseAnotherName() {
  const changed = presentation.value.returnToNameOnClose
    ? props.controller.chooseAnotherName(state.value.adoption)
    : props.controller.chooseAnotherName();
  if (changed) nextTick(() => nameInput.value?.focus());
}

function handleCancel() {
  if (presentation.value.locked) return;
  if (presentation.value.returnToNameOnClose) chooseAnotherName();
  else props.onClose();
}
</script>
