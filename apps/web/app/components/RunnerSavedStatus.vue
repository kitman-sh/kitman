<script setup lang="ts">
defineProps<{ readonly text: string }>()
</script>

<template>
  <p role="status" class="flex items-start gap-1 text-sm text-success">
    <span class="flex h-5 shrink-0 items-center" aria-hidden="true"><UIcon name="i-lucide-circle-check" class="size-4" /></span>
    <span>Saved. {{ text }}</span>
  </p>
</template>
