<template>
  <main class="grid min-h-full place-items-center px-4">
    <LoginForm :redirect="redirect" />
  </main>
</template>

<script setup>
import LoginForm from "../components/LoginForm.vue";
defineProps({ redirect: String });
</script>
