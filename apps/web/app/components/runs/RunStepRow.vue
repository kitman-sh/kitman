<script setup lang="ts">
import type { RunGraphNodeView } from '~/utils/run-page'

defineProps<{ readonly view: RunGraphNodeView }>()
</script>

<template>
  <li :class="`kitman-status-${view.status.role}`">
    <RunsRunStatusGlyph :glyph="view.status.glyph" />
    <span><span class="sr-only">{{ view.status.label }}: </span>{{ view.label }}</span>
    <span class="kitman-step-id">{{ view.node.id }}</span>
    <span class="text-xs text-muted">{{ view.meta }}</span>
    <span v-if="view.fallback" class="text-xs text-muted wrap-anywhere">{{ view.fallback }}</span>
  </li>
</template>
