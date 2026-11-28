<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { agentMark } from '~/utils/task-view'

const props = defineProps<{ state: TeamTask['state'] }>()

const icons: Record<TeamTask['state']['category'], string> = {
  triage: 'i-lucide-inbox',
  backlog: 'i-lucide-circle-dashed',
  unstarted: 'i-lucide-circle',
  started: 'i-lucide-circle-dot',
  completed: 'i-lucide-circle-check',
  canceled: 'i-lucide-circle-x',
  duplicate: 'i-lucide-copy'
}
</script>

<template>
  <UIcon :name="icons[props.state.category]" class="size-4 shrink-0" :style="{ color: props.state.color }" aria-hidden="true" />
  <UIcon
    v-if="props.state.agentPickup"
    :name="agentMark.icon"
    class="size-3.5 shrink-0 text-muted"
    role="img"
    :aria-label="agentMark.label"
  />
</template>
