<script setup lang="ts">
import { kbdValue } from '~/utils/keycaps'

defineProps<{ text: string; keys?: readonly string[] }>()
</script>

<template>
  <UTooltip :text="text" :kbds="(keys ?? []).map(kbdValue)">
    <slot />
  </UTooltip>
</template>
