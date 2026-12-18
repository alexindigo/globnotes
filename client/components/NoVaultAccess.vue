<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <section class="flex min-h-full flex-col items-center justify-center gap-6 px-4 py-6 text-center" aria-labelledby="vault-landing-title">
    <Logo />
    <div class="flex min-w-0 max-w-full flex-col items-center gap-3">
      <h1 id="vault-landing-title" class="text-lg font-semibold">{{ vaults.length ? "Vaults" : "No vault access" }}</h1>
      <ul v-if="vaults.length" class="flex min-w-0 max-w-full flex-col gap-2">
        <li v-for="vault in vaults" :key="vault.id">
          <RouterLink :to="`/${vault.name}/`" class="focus-ring block truncate rounded px-4 py-2.5 hover:bg-theme-background-elevated">
            {{ vault.name }}
          </RouterLink>
        </li>
      </ul>
      <p v-else class="break-words text-sm">You're signed in as {{ login }}.{{ canCreateVault ? " You can create a vault." : "" }}</p>
      <div class="flex flex-wrap justify-center gap-3">
        <RouterLink :to="{ name: 'account' }">
          <CustomButton type="button" size="settings" variant="secondary" label="Account" />
        </RouterLink>
        <CustomButton v-if="canCreateVault" type="button" size="settings" variant="cta" label="Create vault" @click="onCreateVault" />
      </div>
    </div>
  </section>
</template>

<script setup>
import { RouterLink } from "vue-router";
import CustomButton from "./CustomButton.vue";
import Logo from "./Logo.vue";

defineProps({ login: String, canCreateVault: Boolean, vaults: Array, onCreateVault: Function });
</script>
