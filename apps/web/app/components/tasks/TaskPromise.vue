<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'
import type { TaskChange, TaskChangeOutcome } from '~/utils/task-atoms'

const props = defineProps<{ task: TeamTask; change: (change: TaskChange) => Promise<TaskChangeOutcome> }>()

const promise = ref('')

watch(
  () => props.task.promise,
  value => {
    promise.value = value ?? ''
  },
  { immediate: true }
)

const save = () => {
  const value = promise.value.trim()

  if (value === (props.task.promise ?? '')) {
    promise.value = value

    return
  }

  return props.change({ kind: 'edit', edit: { promise: value } })
}
</script>

<template>
  <section aria-labelledby="task-promise" class="space-y-2">
    <h2 id="task-promise" class="text-sm font-semibold">Promise</h2>
    <UTextarea
      v-model="promise"
      variant="ghost"
      :rows="1"
      autoresize
      class="w-full"
      placeholder="What is true once this is done, in one sentence"
      aria-labelledby="task-promise"
      @blur="save"
      @keydown.enter.prevent="save"
      @keydown.escape="promise = task.promise ?? ''"
    />
  </section>
</template>
