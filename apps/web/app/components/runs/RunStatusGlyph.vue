<script setup lang="ts">
import type { RunStatusGlyph } from '~/utils/run-status'

defineProps<{ readonly glyph: RunStatusGlyph }>()

const knockout = 'var(--kitman-surface)'
</script>

<template>
  <svg class="kitman-status-glyph" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
    <template v-if="glyph === 'spinner'">
      <circle cx="9" cy="9" r="7.5" fill="none" stroke="currentColor" stroke-opacity="0.25" stroke-width="2" />
      <path class="kitman-status-spin" d="M9 1.5a7.5 7.5 0 0 1 7.5 7.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
      <circle cx="9" cy="9" r="3" fill="currentColor" />
    </template>
    <template v-else-if="glyph === 'clock'">
      <circle cx="9" cy="9" r="7.5" fill="none" stroke="currentColor" stroke-width="1.6" />
      <path d="M9 5.2V9l2.6 1.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
    </template>
    <template v-else-if="glyph === 'triangle'">
      <path d="M9 .8l8.2 15.2H.8z" fill="currentColor" stroke-linejoin="round" />
      <path d="M9 6.4v4.2" :stroke="knockout" stroke-width="1.9" stroke-linecap="round" />
      <circle cx="9" cy="13.2" r="1.1" :fill="knockout" />
    </template>
    <template v-else>
      <circle cx="9" cy="9" r="8.5" fill="currentColor" />
      <template v-if="glyph === 'question'">
        <path d="M6.6 7a2.4 2.4 0 1 1 3.3 2.2c-.6.3-.9.7-.9 1.3v.3" fill="none" :stroke="knockout" stroke-width="1.8" stroke-linecap="round" />
        <circle cx="9" cy="13.3" r="1.1" :fill="knockout" />
      </template>
      <path v-else-if="glyph === 'cross'" d="M6.2 6.2l5.6 5.6M11.8 6.2l-5.6 5.6" :stroke="knockout" stroke-width="2" stroke-linecap="round" />
      <rect v-else-if="glyph === 'square'" x="5.8" y="5.8" width="6.4" height="6.4" rx="1.2" :fill="knockout" />
      <path v-else-if="glyph === 'pause'" d="M7 5.6v6.8M11 5.6v6.8" :stroke="knockout" stroke-width="2" stroke-linecap="round" />
      <template v-else>
        <path d="M5.4 9.3l2.4 2.4 4.8-5" fill="none" :stroke="knockout" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
        <template v-if="glyph === 'check-dot'">
          <circle cx="14.6" cy="3.6" r="3.2" :fill="knockout" />
          <circle cx="14.6" cy="3.6" r="2" fill="currentColor" />
        </template>
      </template>
    </template>
  </svg>
</template>
