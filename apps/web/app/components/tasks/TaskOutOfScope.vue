<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'
import type { TaskChange, TaskChangeOutcome } from '~/utils/task-atoms'
import TaskTextList from './TaskTextList.vue'

const props = defineProps<{ task: TeamTask; change: (change: TaskChange) => Promise<TaskChangeOutcome> }>()

// One array, so a Task that changes elsewhere does not reset an entry being typed.
const noCases: readonly string[] = []

const save = (outOfScope: readonly string[]) => props.change({ kind: 'edit', edit: { outOfScope } })
</script>

<template>
  <TaskTextList
    id="task-out-of-scope"
    heading="Out of scope"
    icon="i-lucide-minus"
    noun="case"
    :entries="task.outOfScope ?? noCases"
    :save="save"
  />
</template>
