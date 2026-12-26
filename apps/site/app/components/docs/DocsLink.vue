<script setup lang="ts">
import { site } from '#shared/site'

const { href } = defineProps<{ readonly href: string }>()

/** Guides are read elsewhere too, so they link the rest of the site by its full address. */
const inside = computed(() => {
  const path = href.startsWith(`${site.url}/`) ? href.slice(site.url.length) : href

  return path.startsWith('/') && path !== site.app && !path.startsWith(`${site.app}/`) ? path : undefined
})
</script>

<template>
  <NuxtLink v-if="inside" :to="inside"><slot /></NuxtLink>
  <a v-else :href="href"><slot /></a>
</template>
