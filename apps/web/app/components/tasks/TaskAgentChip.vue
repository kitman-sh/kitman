<script setup lang="ts">
import type { TaskAgent } from '@kitman/core'
import { agentStatus } from '~/utils/task-runs'

const props = defineProps<{ taskKey: string; agent: TaskAgent | undefined; compact?: boolean }>()

const status = computed(() => (props.agent === undefined ? undefined : agentStatus(props.taskKey, props.agent)))
</script>

<template>
  <NuxtLink
    v-if="agent && status"
    :to="`/runs/${encodeURIComponent(agent.runId)}`"
    :class="['kitman-task-agent', `kitman-status-${status.role}`]"
    :aria-label="status.name"
  >
    <span class="kitman-agent-avatar" aria-hidden="true"><UIcon name="i-lucide-bot" class="size-3" /></span>
    <span :class="{ 'max-lg:sr-only': compact }">{{ agent.loop.title }} agent</span>
    <RunsRunStatusGlyph :glyph="status.glyph" />
    <span :class="{ 'max-lg:sr-only': compact }">{{ status.label }}</span>
  </NuxtLink>
</template>
