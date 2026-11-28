<script setup lang="ts">
import type { RunStatusView } from '~/utils/run-status'

defineProps<{
  readonly status: RunStatusView
  /** Leaves only the glyph showing below the large breakpoint; the label stays in the name. */
  readonly compact?: boolean
}>()
</script>

<template>
  <span :class="['kitman-status-pill', `kitman-status-${status.role}`]" :aria-label="status.name" role="img">
    <RunsRunStatusGlyph :glyph="status.glyph" />
    <span :class="{ 'max-lg:sr-only': compact }">{{ status.label }}</span>
  </span>
</template>
