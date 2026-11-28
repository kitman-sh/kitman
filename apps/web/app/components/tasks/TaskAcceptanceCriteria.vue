<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'
import type { TaskChange, TaskChangeOutcome } from '~/utils/task-atoms'
import TaskTextList from './TaskTextList.vue'

const props = defineProps<{ task: TeamTask; change: (change: TaskChange) => Promise<TaskChangeOutcome> }>()

const save = (acceptanceCriteria: readonly string[]) => props.change({ kind: 'edit', edit: { acceptanceCriteria } })
</script>

<template>
  <TaskTextList
    id="task-acceptance-criteria"
    heading="Acceptance Criteria"
    icon="i-lucide-square-check"
    noun="criterion"
    :entries="task.acceptanceCriteria"
    :save="save"
  />
</template>
