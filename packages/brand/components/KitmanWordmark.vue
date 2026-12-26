<script setup lang="ts">
import { computed } from 'vue'
import { wordBall, wordBox } from '../src/dog'

/** The wordmark. The K is Kitman, looking up at its ball: the dot on the i. */
const { height } = defineProps<{ readonly height: number }>()

/** Small, its mark has a wider gap and a bigger eye. */
const outline = computed(() => (height <= 26 ? '#k-mark-small' : '#k-mark'))

const viewBox = `${wordBox.x} ${wordBox.y} ${wordBox.width} ${wordBox.height}`

const width = computed(() => Math.round((height * wordBox.width * 10) / wordBox.height) / 10)
</script>

<template>
  <svg class="wordmark" :viewBox="viewBox" :width="width" :height="height" role="img" aria-label="Kitman">
    <use :href="outline" fill="currentColor" />
    <use href="#k-word" fill="currentColor" />
    <circle class="wordmark-ball" :cx="wordBall.x" :cy="wordBall.y" :r="wordBall.r" fill="var(--ball)" />
  </svg>
</template>

<style scoped>
.wordmark {
  flex: none;
  overflow: visible;
}
</style>
