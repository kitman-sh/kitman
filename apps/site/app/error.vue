<script setup lang="ts">
import type { NuxtError } from '#app'

const { error } = defineProps<{ readonly error: NuxtError }>()

const code = computed(() => error.status ?? 500)

useSeoMeta({
  title: () => (code.value === 404 ? 'Failed to fetch · Kitman' : 'That broke · Kitman'),
  robots: 'noindex'
})
</script>

<template>
  <div>
    <KitmanSprite />
    <main id="main">
      <LostYard v-if="code === 404" />
      <LostTrouble v-else :code="code" />
    </main>
  </div>
</template>
