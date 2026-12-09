<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { Exit } from 'effect'
import type { TaskChangeFrom, TaskChangeOutcome } from '~/utils/task-atoms'
import TaskTextList from './TaskTextList.vue'

const props = defineProps<{ task: TeamTask; change: (change: TaskChangeFrom) => Promise<TaskChangeOutcome> }>()

const save = (next: (entries: readonly string[]) => readonly string[] | undefined) =>
  props
    .change(task => {
      const acceptanceCriteria = next(task.acceptanceCriteria)

      return acceptanceCriteria === undefined
        ? undefined
        : { kind: 'edit', edit: { acceptanceCriteria, expectedRevision: task.revision } }
    })
    .then(outcome => (outcome !== undefined && Exit.isSuccess(outcome) ? outcome.value.acceptanceCriteria : undefined))
</script>

<template>
  <TaskTextList
    id="task-acceptance-criteria"
    heading="Acceptance Criteria"
    icon="i-lucide-square-check"
    noun="criterion"
    :owner="task.id"
    :entries="task.acceptanceCriteria"
    :save="save"
  />
</template>
