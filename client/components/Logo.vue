<template>
  <div class="flex min-w-0 items-center">
    <span
      :class="{ 'hidden sm:flex': props.responsive }"
      class="flex max-w-full min-w-0 items-center"
    >
      <img
        v-if="customLogo"
        :src="brandUrl(customLogo)"
        class="h-[46px] flex-shrink-0"
        :class="{ 'mr-2.5': brandName }"
        alt=""
      />
      <span v-else-if="brandName" class="mr-2.5 flex-shrink-0" v-html="iconSvgTinted"></span>
      <span v-else class="flex-shrink-0" v-html="logoSvgTinted"></span>
      <span
        v-if="brandName"
        class="inline-block min-w-0 truncate font-normal"
        :style="{ fontFamily: 'Poppins, sans-serif', fontSize: '38px', lineHeight: '46px', color: '#9CAFBF', maxWidth: '100%' }"
      >{{ brandName }}</span>
      <span
        v-if="vaultSuffix"
        data-vault-suffix
        class="inline-block min-w-0 truncate font-normal text-theme-text-very-muted"
        :style="{ fontFamily: 'Poppins, sans-serif', fontSize: '38px', lineHeight: '46px' }"
      >{{ vaultSuffix }}</span>
    </span>
    <!-- Icon only slot (small screens): custom icon.svg → bundled SVG -->
    <span v-if="props.responsive" class="sm:hidden">
      <img v-if="customIcon" :src="brandUrl(customIcon)" class="h-9" alt="" />
      <span v-else v-html="iconSvgTinted"></span>
    </span>
  </div>
</template>

<script setup>
import { computed } from "vue";

import { liveBrandUrl as brandUrl, tintBrandSvg } from "../brand.js";
import iconSvg from "../assets/brand/icon.svg?raw";
import logoSvg from "../assets/brand/logo.svg?raw";
import { useGlobalStore } from "../globalStore.js";

const props = defineProps({
  responsive: {
    type: Boolean,
    default: false,
  },
  vaultName: { type: String, default: "" },
});

const globalStore = useGlobalStore();

const brand = computed(() => globalStore.config.brand ?? {});
const brandFiles = computed(() => brand.value.files ?? []);
// Custom uploads keep their extension — find logo.* / icon.*.
const customLogo = computed(() =>
  brandFiles.value.find((f) => f.startsWith("logo.")),
);
const customIcon = computed(() =>
  brandFiles.value.find((f) => f.startsWith("icon.")),
);
const brandName = computed(() => brand.value.name ?? "");
const vaultSuffix = computed(() => (props.vaultName ? `/${props.vaultName}` : ""));

// No custom logo: keep the bundled lockup but recolor its brand-blue
// square (#38BDF8) to the brand accent when one is set.
const logoSvgTinted = computed(() => tintBrandSvg(logoSvg, brand.value.accent));
const iconSvgTinted = computed(() => tintBrandSvg(iconSvg, brand.value.accent));

</script>
