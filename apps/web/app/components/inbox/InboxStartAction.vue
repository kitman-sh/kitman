<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import TaskStartRun from '~/components/tasks/TaskStartRun.vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { taskAtom } from '~/utils/task-atoms'

const props = defineProps<{ workspaceId: string; taskRef: string }>()

const task = useAtomValue(() => taskAtom(props.workspaceId)(props.taskRef))

const current = computed(() => readValue(readView(task.value)))
</script>

<template>
  <section class="kitman-inbox-action space-y-3" aria-labelledby="inbox-action-heading">
    <h2 id="inbox-action-heading" class="text-sm font-semibold text-highlighted">Start</h2>
    <TaskStartRun v-if="current" :workspace-id="workspaceId" :task="current" :shortcut="false" />
    <USkeleton v-else class="h-8 w-32" />
  </section>
</template>
