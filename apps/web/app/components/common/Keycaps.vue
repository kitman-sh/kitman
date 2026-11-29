<script setup lang="ts">
import { kbdValue } from '~/utils/keycaps'

defineProps<{ keys: readonly string[] }>()
</script>

<template>
  <span class="inline-flex gap-0.5">
    <UKbd v-for="(key, index) in keys" :key="index" :value="kbdValue(key)" />
  </span>
</template>
