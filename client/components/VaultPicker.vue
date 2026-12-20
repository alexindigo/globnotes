<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <section class="flex min-h-full items-center justify-center p-6" aria-labelledby="vault-landing-title">
    <div class="grid w-full max-w-[520px] justify-items-center gap-5">
      <header class="grid max-w-full justify-items-center gap-2 text-center">
        <Logo />
        <h1 id="vault-landing-title" class="mt-2 text-xl font-semibold">{{ presentation.title }}</h1>
        <p v-if="presentation.subtitle" class="break-words text-sm text-theme-text-muted">{{ presentation.subtitle }}</p>
      </header>
      <ul v-if="presentation.items.length" class="w-full divide-y divide-theme-border rounded-lg border border-theme-border">
        <li v-for="item in presentation.items" :key="item.id">
          <component
            :is="item.available ? RouterLink : 'button'"
            :to="item.to"
            :type="item.available ? undefined : 'button'"
            :disabled="item.available ? undefined : true"
            class="flex min-h-14 w-full items-center gap-3 rounded-md px-3 py-2.5 text-left"
            :class="item.available
              ? 'focus-ring hover:bg-theme-background-elevated focus-visible:bg-theme-background-elevated'
              : 'cursor-default text-theme-text-muted'"
          >
            <span class="grid size-8 shrink-0 place-items-center rounded-md bg-theme-background-elevated">
              <Icon :icon="item.available ? tabFolder : tabAlertCircle" size="18" />
            </span>
            <span class="min-w-0 flex-1 truncate font-semibold">{{ item.name }}</span>
            <span v-if="item.role" class="shrink-0 whitespace-nowrap px-2 py-0.5 text-[13px] text-theme-text-muted">{{ item.role }}</span>
            <span v-if="item.available" class="grid size-8 shrink-0 place-items-center text-theme-text-muted">
              <Icon :icon="tabChevronRight" size="18" />
            </span>
            <span v-else class="shrink-0 whitespace-nowrap px-2 py-0.5 text-[13px] text-theme-warning">
              <span class="hidden sm:inline">{{ item.statusLabel }}</span>
              <span class="sm:hidden">{{ item.statusShortLabel }}</span>
            </span>
          </component>
        </li>
      </ul>
      <div class="flex flex-wrap justify-center gap-3">
        <RouterLink v-if="presentation.showAccount" :to="{ name: 'account' }">
          <CustomButton type="button" size="settings" variant="secondary" label="Account" />
        </RouterLink>
        <CustomButton v-if="presentation.showCreateVault" type="button" size="settings" variant="cta" label="Create vault" @click="onCreateVault" />
        <CustomButton v-if="presentation.showSignIn" type="button" size="settings" variant="secondary" label="Sign in" @click="onSignIn" />
      </div>
    </div>
  </section>
</template>

<script setup>
import { RouterLink } from "vue-router";
import { tabAlertCircle, tabChevronRight, tabFolder } from "../icons.js";
import CustomButton from "./CustomButton.vue";
import Icon from "./Icon.vue";
import Logo from "./Logo.vue";

defineProps({
  presentation: { type: Object, required: true },
  onCreateVault: { type: Function, required: true },
  onSignIn: { type: Function, required: true },
});
</script>
