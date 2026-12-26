<script setup lang="ts">
const { href } = defineProps<{ readonly href: string }>()
</script>

<template>
  <NuxtLink v-if="href.startsWith('/')" :to="href"><slot /></NuxtLink>
  <a v-else :href="href"><slot /></a>
</template>
