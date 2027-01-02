<!-- SPDX-License-Identifier: LGPL-3.0-only -->

<template>
  <Modal
    ref="modal"
    v-model="isVisible"
    name="settings"
    anchor="viewport-center"
    scroll="content"
    class="!mx-1 !w-full [--settings-inline-inset:1rem] sm:!mx-4 sm:!w-[80dvw]"
    labelledby="settings-modal-title"
    trap-focus
    :keydown-handler="captureKey"
    :close-handler-override="requestClose"
  >
    <div class="settings-text flex min-h-0 flex-1 flex-col">
      <div class="flex items-center justify-between gap-2 border-b border-theme-border py-3 [padding-inline:var(--settings-inline-inset)]">
        <div class="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <h2
            id="settings-modal-title"
            class="settings-heading font-semibold text-theme-text"
          >Settings</h2>
          <span
            v-if="versionLabel"
            data-app-version
            class="min-w-0 max-w-full truncate settings-small text-theme-text-muted"
          >{{ versionLabel }}</span>
        </div>
        <CustomButton
          type="button"
          variant="text"
          text-tone="normal"
          class="shrink-0"
          aria-label="Close settings"
          icon-size="1.25rem"
          :icon-path="tabClose"
          @click="requestClose"
        />
      </div>
      <div class="flex min-h-0 flex-1 flex-col sm:flex-row">
        <SettingsNav ref="settingsNav" :groups="groupedPages" :attention-items="attentionItems" :on-select="selectPage"
          :can-create-vault="canCreateVault" :on-create-vault="requestCreateVault"
          :vault-scope="vaultScope" :on-select-vault="requestSelectVault" />
        <div class="min-w-0 flex-1 overflow-y-auto p-4 sm:p-6" data-settings-content :data-settings-current-page="currentPageId">
          <SettingsPage v-if="currentPage?.kind === 'unsupported'" :title="pluginPageHeader.title" :description="pluginPageHeader.description">
            <template #action><CustomButton size="settings" type="button" label="Manage in Plugins" variant="secondary" @click="managePlugin(currentPage.owner)" /></template>
            <SettingsTabs :pages="pluginPageHeader.pages" :selected="currentPageId" :on-select="selectPage">
            <p class="settings-text text-theme-danger">
              This settings page uses an unsupported renderer
              ({{ currentPage.renderer?.kind }}). It cannot be displayed in
              this version of globnotes.
            </p>
            </SettingsTabs>
          </SettingsPage>
          <SettingsPage v-else-if="currentPage?.kind === 'plugin-page'" :title="pluginPageHeader.title" :description="pluginPageHeader.description" :status="currentPageStatus">
          <template #action><CustomButton size="settings" type="button" label="Manage in Plugins" variant="secondary" @click="managePlugin(currentPage.owner)" /></template>
          <SettingsTabs :pages="pluginPageHeader.pages" :selected="currentPageId" :on-select="selectPage">
          <DeclarativeSettingsPage
            :key="currentPageId"
            :page="currentPage.descriptor"
            :snapshot="currentSnapshot"
            :on-browse="field=>browseField(currentPageId,field)"
            @edit="pageState.edit(currentPageId, $event.key, $event.raw)"
            @commit="pageState.commit(currentPageId, $event)"
            @reload="reloadCurrentPage"
            @retry="pageState.retry(currentPageId)"
          />
          </SettingsTabs>
          </SettingsPage>
          <AccountSettings v-else-if="currentPage?.kind === 'account' && session.identityControllers" :controller="session.identityControllers.account" />
          <AccessSettings v-else-if="currentPage?.kind === 'access' && session.identityControllers" :controller="session.identityControllers.access" />
          <PluginBrowsePage v-else-if="currentPage?.kind === 'plugins' && pluginBrowse" :sections="pluginBrowse.sections" :restart="pluginBrowse.restart" :step-notice="pluginStepNotice" :reviewing="pluginReview?.id"
            :on-back="backToPlugins" :on-retry="id=>session.sources.retrySource(id)" :on-version-review="target=>session.sources.openReview(target)" :on-version-check="()=>session.sources.check()" />
          <SettingsPage v-else-if="currentPage" :title="currentPage.label" :description="currentPage.description" :status="currentPageStatus">
            <!-- Appearance: the theme list content (values + callbacks;
             the legacy popup wrapper is not rendered here). -->
            <AppearanceSettingsPage v-if="currentPage.preference === 'appearance'" :snapshot="appearanceSnapshot" :selected="core.currentTheme.value" :on-select="core.setTheme" />
            <KeybindingsSettingsPage v-else-if="currentPage.preference === 'keybindings'" :layers="core.layers" :snapshot="keybindingSnapshot" :on-layer="core.setLayer" :on-capture="core.startCapture" :on-reset="core.resetBinding" />
             <BrandingSettingsPage v-else-if="currentPage.kind === 'branding'" :snapshot="brandingSnapshot" :on-edit="core.editBrand" :on-clear-accent="core.clearAccent" :on-pick-file="core.chooseFile" :on-discard-file="core.discardFile" :on-remove-file="core.removeFile" :on-save="()=>core.saveBrand()" :on-reset="resetCoreBranding" :on-review="core.reviewBrand" :on-cancel="session.cancelBranding" />
             <SyncSettingsPage v-else-if="currentPage.kind === 'sync'" :snapshot="driverSnapshot" :controller="session.drivers" :on-plugins="()=>selectPage('core:plugins')" :on-manage="managePlugin" :on-discard="session.discardDriverDraft" :on-cancel-add="session.cancelDriverAdd" />
            <!-- Plugins: vault-owned inventory + enablement (the old
             localStorage switches are legacy preferences, shown once). -->
            <PluginInventorySettingsPage v-else-if="currentPage.kind === 'plugins'" ref="inventoryPage"
              :groups="pluginRowGroups" :sources="pluginSources" :step-notice="pluginStepNotice" :reviewing="pluginReview?.id"
              :on-version-review="target=>session.sources.openReview(target)" :on-version-check="()=>session.sources.check()"
              :on-sources-check="()=>session.sources.checkForUpdates()" :on-browse="()=>session.sources.openBrowse()"
              :auto-enable="autoEnableView" :auto-update="autoUpdateView" :on-auto-update="toggleAutoUpdate" :on-expansion="toggleExpansion"
              :on-open-page="selectPage" :on-auto-enable="toggleAutoEnable" :on-enabled="togglePluginRow"
              :on-policy-review="session.inventory.review" :on-policy-retry="session.inventory.retry" :on-policy-discard="discardInventoryChoice"
              :on-master="session.togglePermissionMaster" :on-host="session.permissionHostAction"
              :on-review="permissions.review" :on-retry="permissions.retry" :on-discard="discardPermission" />
            <SettingRow v-else-if="currentPage.preference === 'editor'" label="Line numbers when reading" help="Show line numbers beside code blocks when reading notes. This preference is stored in this browser." short v-slot="row">
              <Toggle :id="row.id" :aria-labelledby="row.labelledby" :aria-describedby="row.describedby" :is-on="core.viewLineNumbers.value" @click="session.toggleLineNumbers" />
            </SettingRow>
            <SettingRow v-else-if="currentPage.preference === 'diagnostics'" label="Debug notifications" help="Show diagnostic notifications in this browser while investigating a problem." short v-slot="row">
              <Toggle :id="row.id" :aria-labelledby="row.labelledby" :aria-describedby="row.describedby" :is-on="core.debugEnabled.value" @click="session.toggleDebug" />
            </SettingRow>
            <p v-else class="settings-text text-theme-text-muted">This page has no options.</p>
          </SettingsPage>
        </div>
      </div>
    </div>
  </Modal>
  <PluginReviewDialog v-if="isVisible && pluginReview" :view="pluginReview" :on-tick="key=>session.sources.tick(key)" :on-confirm="()=>session.sources.confirm()" :on-cancel="()=>session.sources.cancel()" />
  <ConfirmModal button-size="settings" :model-value="riskVisible" action-layout="grouped" :title="riskTitle" :message="riskMessage" :confirm-button-text="riskConfirmText" :confirm-button-style="riskConfirmStyle" @update:model-value="session.setRiskVisible" @confirm="resolveRisk(true)" @cancel="resolveRisk(false)" />
  <Modal :model-value="!!pathChoice" name="settings-path-choice" anchor="dialog" scroll="content" labelledby="settings-path-title" trap-focus :close-handler-override="closePathChoice">
    <section v-if="pathChoice" class="settings-text flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-6"><h2 id="settings-path-title" class="settings-heading font-semibold">Choose {{ pathChoice.field.type }} in this vault</h2>
      <p v-if="pathChoiceError" role="alert">{{ pathChoiceError }}</p>
      <nav aria-label="Current folder" class="flex flex-wrap items-center gap-1"><template v-for="(crumb,index) in pathCrumbs" :key="crumb.path"><span v-if="index" aria-hidden="true">/</span><span v-if="index===pathCrumbs.length-1 || pathLoading" :aria-current="index===pathCrumbs.length-1 ? 'location' : undefined" class="settings-text">{{ crumb.label }}</span><CustomButton size="settings" v-else type="button" variant="secondary" :label="crumb.label" @click="loadPathChoices(crumb.path)" /></template></nav>
      <CustomButton size="settings" v-if="pathChoice.root && !pathLoading" type="button" label="Up one level" variant="secondary" class="self-start" @click="loadPathChoices(parentPath(pathChoice.root))" />
      <p v-if="pathLoading" role="status" class="settings-help text-theme-text-muted">Loading this folder…</p>
      <p v-else-if="!pathEntries.length && !pathChoiceError" class="settings-help text-theme-text-muted">This folder is empty.</p>
      <ul v-else class="flex min-w-0 flex-col gap-2"><li v-for="entry in pathEntries" :key="entry.path"><CustomButton size="settings" variant="secondary" type="button" class="w-full" :label="`${entry.label}${entry.directory ? '/' : ''}`" @click="session.choosePathEntry(entry)"><Icon v-if="entry.directory" :icon="tabFolder" class="shrink-0" width="18" height="18" /></CustomButton></li></ul>
      <SettingsActions class="mt-auto"><template #end><CustomButton size="settings" type="button" label="Cancel" variant="secondary" @click="closePathChoice" /><CustomButton size="settings" v-if="pathChoice.field.type==='folder' && pathChoice.canSelect" type="button" label="Use this folder" variant="cta" @click="selectPath(pathChoice.root)" /></template></SettingsActions>
    </section>
  </Modal>
  <ConfirmModal
    button-size="settings"
    :model-value="departureVisible"
    action-layout="grouped"
    title="Unsaved changes"
    :message="departureMessage"
    :confirm-button-text="departureConfirmText"
    :confirm-disabled="!departureCanSave"
    hide-unavailable
    reject-button-text="Discard"
    cancel-button-text="Keep editing"
    @update:model-value="session.setDepartureVisible"
    @confirm="decideDeparture('save')"
    @reject="decideDeparture('discard')"
    @cancel="decideDeparture('cancel')"
  />
  <!-- Stays open while its check runs; the session decides when it goes. -->
  <ConfirmModal
    button-size="settings"
    :model-value="!!departureNotice"
    action-layout="grouped"
    :title="departureNotice?.title"
    :message="departureNotice?.message"
    :confirm-button-text="departureNotice?.actionLabel"
    :confirm-disabled="!departureNotice?.action || departureNotice.checking"
    :hide-unavailable="!departureNotice?.action"
    cancel-button-text="Stay here"
    :reject-button-text="departureNotice?.leaveLabel"
    :reject-disabled="departureNotice?.checking"
    @update:model-value="() => {}"
    @confirm="session.actOnDepartureNotice"
    @reject="session.leaveAnyway"
    @cancel="session.stayOnPage"
  />
</template>

<script setup>
import { nextTick, onBeforeUnmount, ref, toRefs } from "vue";
import { createSettingsSession } from "../settingsSession.js";
import Modal from "./Modal.vue";
import ConfirmModal from "./ConfirmModal.vue";
import CustomButton from "./CustomButton.vue";
import DeclarativeSettingsPage from "./DeclarativeSettingsPage.vue";
import { tabClose, tabFolder } from "../icons.js";
import Icon from './Icon.vue';
import Toggle from "./Toggle.vue";
import PluginInventorySettingsPage from "./PluginInventorySettingsPage.vue";
import PluginBrowsePage from "./PluginBrowsePage.vue";
import PluginReviewDialog from "./PluginReviewDialog.vue";
import SettingsNav from './settings/SettingsNav.vue';
import SettingsPage from './settings/SettingsPage.vue';
import AccountSettings from './settings/AccountSettings.vue';
import AccessSettings from './settings/AccessSettings.vue';
import SettingsTabs from './settings/SettingsTabs.vue';
import SettingRow from './settings/SettingRow.vue';
import SettingsActions from './SettingsActions.vue';
import { useGlobalStore } from "../globalStore.js";
import AppearanceSettingsPage from "./AppearanceSettingsPage.vue";
import KeybindingsSettingsPage from "./KeybindingsSettingsPage.vue";
import BrandingSettingsPage from "./BrandingSettingsPage.vue";
import SyncSettingsPage from "./SyncSettingsPage.vue";

const props = defineProps({ permissionController: Object, identityControllers: Object,
  writable: { type: Boolean, default: false }, canCreateVault: { type: Boolean, default: false }, vaultScope: Object, vaultOpens: Function });
const isVisible = defineModel({ type: Boolean });
const emit = defineEmits(["logout", "create-vault", "select-vault"]);
const globalStore = useGlobalStore();
const modal = ref(null);
const settingsNav = ref(null);
const inventoryPage = ref(null);
const session = createSettingsSession({
  permissionController: props.permissionController,
  identityControllers: props.identityControllers,
  config: () => globalStore.config,
  applyBrand: fresh => { globalStore.config = { ...globalStore.config, brand: fresh }; },
  writable: () => props.writable,
  isVisible: () => isVisible.value,
  setVisible: value => { isVisible.value = value; },
  focus: () => modal.value?.focus(),
  canCreateVault: () => props.canCreateVault,
  onCreateVault: () => emit("create-vault"),
  showVaultScope: () => props.vaultScope?.showSelector,
  onSelectVault: (vault, page) => emit("select-vault", vault, page),
  vaultOpens: props.vaultOpens,
});
const { core, permissions, pageState,
  openSettings, selectPage, requestClose, requestCreateVault, requestSelectVault, reloadCurrentPage, decideDeparture,
   togglePluginRow, toggleAutoEnable, toggleAutoUpdate, discardInventoryChoice, managePlugin, toggleExpansion,
   discardPermission, resolveRisk,
  resetCoreBranding, parentPath, closePathChoice, browseField, loadPathChoices, selectPath,
} = session;
const { brandingSnapshot, keybindingSnapshot, appearanceSnapshot, driverSnapshot, attentionItems, versionLabel, currentPageId,
  riskVisible, riskTitle, riskMessage, riskConfirmText, riskConfirmStyle, pathChoice, pathEntries, pathChoiceError, pathLoading, pathCrumbs,
  departureVisible, departureMessage, departureCanSave, departureConfirmText, departureNotice,
    groupedPages, currentSnapshot, currentPage, currentPageStatus,
   pluginRowGroups, pluginSources, pluginStepNotice, pluginReview, pluginBrowse, autoEnableView, autoUpdateView, pluginPageHeader,
} = toRefs(session.state);

/** The focus goes back to the button that opened Browse. */
async function backToPlugins() { session.sources.closeBrowse(); await nextTick(); inventoryPage.value?.focusBrowse(); }
function captureKey(event) {
  if (settingsNav.value?.dismissVaultMenuOnKey(event)) {
    // Escape stops here; Tab continues through the modal's normal focus trap.
    return event.key === "Escape";
  }
  return core.captureKey(event);
}

onBeforeUnmount(session.dispose);
defineExpose({ openSettings, selectPage, confirmDeparture: session.confirmDeparture });
</script>
