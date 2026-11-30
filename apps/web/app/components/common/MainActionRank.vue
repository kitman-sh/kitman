<script setup lang="ts">
const props = defineProps<{ readonly position: number }>()

provideMainActionRank(() => props.position)
</script>

<template>
  <slot />
</template>
