<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { priorities } from '~/utils/task-view'

const props = defineProps<{ priority: TeamTask['priority'] }>()

const priority = computed(() => priorities.find(candidate => candidate.value === props.priority) ?? priorities[0])
</script>

<template>
  <UIcon
    :name="priority.icon"
    class="size-4 shrink-0"
    :class="props.priority === 'urgent' ? 'text-error' : 'text-muted'"
    role="img"
    :aria-label="priority.label"
  />
</template>
