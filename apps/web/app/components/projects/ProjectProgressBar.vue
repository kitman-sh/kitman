<script setup lang="ts">
defineProps<{ meter: { readonly value: number; readonly label: string }; label: string }>()
</script>

<template>
  <div class="kitman-project-progress">
    <UProgress :model-value="meter.value" size="sm" class="flex-1" :aria-label="`${label}: ${meter.label} done`" />
    <span class="text-xs text-muted tabular-nums">{{ meter.label }}</span>
  </div>
</template>
