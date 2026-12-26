<script setup lang="ts">
/** Your machine: where Kitman works. The `roof` slot is drawn on the roof, under the sign. */
const {
  body = 'var(--white)',
  roof = 'var(--ink)',
  sign = 'localhost'
} = defineProps<{
  readonly body?: string
  readonly roof?: string
  readonly sign?: string
}>()
</script>

<template>
  <svg class="kennel" viewBox="0 0 230 204" aria-hidden="true">
    <path :fill="body" d="M28 88h174v110a6 6 0 0 1-6 6H34a6 6 0 0 1-6-6z" />
    <path :fill="roof" d="M108.7 5.6a10 10 0 0 1 12.6 0l101 82a9 9 0 0 1-5.7 16H13.4a9 9 0 0 1-5.7-16z" />
    <slot name="roof" />
    <path fill="var(--ink)" d="M75 204v-46a40 40 0 0 1 80 0v46z" />
    <rect x="66" y="58" width="98" height="28" rx="6" fill="var(--butter)" />
    <text x="115" y="77" text-anchor="middle" fill="var(--ink)">{{ sign }}</text>
    <slot />
  </svg>
</template>

<style scoped>
.kennel {
  overflow: visible;
}

text {
  font: 700 15px var(--code);
}
</style>
