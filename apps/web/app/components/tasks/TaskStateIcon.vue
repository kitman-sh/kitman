<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { agentMark, taskStateIcons } from '~/utils/task-view'

const props = defineProps<{ state: TeamTask['state'] }>()
</script>

<template>
  <UIcon :name="taskStateIcons[props.state.category]" class="size-4 shrink-0" :style="{ color: props.state.color }" aria-hidden="true" />
  <UIcon
    v-if="props.state.agentPickup"
    :name="agentMark.icon"
    class="size-3.5 shrink-0 text-muted"
    role="img"
    :aria-label="agentMark.label"
  />
</template>
