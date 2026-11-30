<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { Exit } from 'effect'
import type { TaskChangeFrom, TaskChangeOutcome } from '~/utils/task-atoms'
import TaskTextList from './TaskTextList.vue'

const props = defineProps<{ task: TeamTask; change: (change: TaskChangeFrom) => Promise<TaskChangeOutcome> }>()

// One array, so a Task that changes elsewhere does not reset an entry being typed.
const noCases: readonly string[] = []

const save = (next: (entries: readonly string[]) => readonly string[] | undefined) =>
  props
    .change(task => {
      const outOfScope = next(task.outOfScope ?? noCases)

      return outOfScope === undefined ? undefined : { kind: 'edit', edit: { outOfScope } }
    })
    .then(outcome => (outcome !== undefined && Exit.isSuccess(outcome) ? (outcome.value.outOfScope ?? noCases) : undefined))
</script>

<template>
  <TaskTextList
    id="task-out-of-scope"
    heading="Out of scope"
    icon="i-lucide-minus"
    noun="case"
    :owner="task.id"
    :entries="task.outOfScope ?? noCases"
    :save="save"
  />
</template>
