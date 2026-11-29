<script setup lang="ts">
import type { TaskAgent } from '@kitman/core'
import { agentStatus } from '~/utils/task-runs'

const props = defineProps<{
  taskKey: string
  agent: TaskAgent | undefined
  /** Leaves the Loop's title to the name and tooltip, and only the glyph below the large breakpoint. */
  compact?: boolean
}>()

const status = computed(() => (props.agent === undefined ? undefined : agentStatus(props.taskKey, props.agent)))
</script>

<template>
  <NuxtLink
    v-if="agent && status"
    :to="`/runs/${encodeURIComponent(agent.runId)}`"
    :class="['kitman-task-agent', `kitman-status-${status.role}`]"
    :aria-label="status.name"
    :title="compact ? status.name : undefined"
  >
    <span class="kitman-agent-avatar" aria-hidden="true"><UIcon name="i-lucide-bot" class="size-3" /></span>
    <span :class="{ 'sr-only': compact }">{{ agent.loop.title }} agent</span>
    <RunsRunStatusGlyph :glyph="status.glyph" />
    <span :class="{ 'max-lg:sr-only': compact }">{{ status.label }}</span>
  </NuxtLink>
</template>
