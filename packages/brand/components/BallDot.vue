<script setup lang="ts">
/** Kitman's full stop is its ball. */
const { color = 'var(--ball)' } = defineProps<{ readonly color?: string }>()
</script>

<template>
  <span class="dot" aria-hidden="true" :style="{ background: color }" />
</template>

<style scoped>
.dot {
  display: inline-block;
  width: 0.2em;
  height: 0.2em;
  margin-left: 0.045em;
  border-radius: 50%;
}
</style>
