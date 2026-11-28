<script setup lang="ts">
import type { RunDisplayState } from '@kitman/core'
import { miniGraphLabel } from '~/utils/run-list'
import { runStatus } from '~/utils/run-status'

const props = defineProps<{ readonly states: readonly RunDisplayState[] }>()

const drawn = 10

const glyphs = computed(() => props.states.slice(0, drawn).map(state => runStatus(state)))
</script>

<template>
  <span class="kitman-run-mini" role="img" :aria-label="miniGraphLabel(states)">
    <template v-for="(glyph, index) in glyphs" :key="index">
      <span v-if="index > 0" class="kitman-run-mini-link" />
      <span :class="['kitman-run-mini-glyph', `kitman-status-${glyph.role}`]"><RunsRunStatusGlyph :glyph="glyph.glyph" /></span>
    </template>
    <span v-if="states.length > drawn" class="kitman-run-mini-more" aria-hidden="true">+{{ states.length - drawn }}</span>
  </span>
</template>
