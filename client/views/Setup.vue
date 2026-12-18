<!-- SPDX-License-Identifier: LGPL-3.0-only -->
<template>
  <Modal :model-value="true" name="setup" anchor="viewport-center" trap-focus
    labelledby="identity-setup-title" :close-handler-override="keepOpen" class="!w-[calc(100%-2rem)] !max-w-screen-lg p-6">
    <IdentitySetupForm :controller="setup" />
  </Modal>
</template>
<script setup>
import { inject, onMounted } from 'vue';
import IdentitySetupForm from '../components/IdentitySetupForm.vue';
import Modal from '../components/Modal.vue';
import { IDENTITY_APPLICATION } from '../identityApplication.js';
const { setup } = inject(IDENTITY_APPLICATION);
onMounted(setup.loadStatus);
const keepOpen = () => {};
</script>
