<script setup lang="ts">
import { useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { createSubTaskAtom, subTasksAtom } from '~/utils/task-relations'
import TaskDeliveryChips from './TaskDeliveryChips.vue'
import TaskStateIcon from './TaskStateIcon.vue'

const props = defineProps<{ workspaceId: string; task: TeamTask }>()

const subTasks = useAtomValue(() => subTasksAtom(props.workspaceId)(props.task.id))

const list = computed(() => readValue(readView(subTasks.value)))

const create = useAtomSet(() => createSubTaskAtom, { mode: 'promiseExit' })

const toast = useToast()

const title = ref('')

const saving = ref(false)

const add = async () => {
  const value = title.value.trim()

  if (value.length === 0 || saving.value) return
  saving.value = true
  const exit = await create({ workspaceId: props.workspaceId, parent: props.task, title: value })
  saving.value = false

  if (Exit.isSuccess(exit)) title.value = ''
  else
    toast.add({
      title: 'The sub-task was not made',
      description: failureMessage(exit.cause),
      color: 'error',
      icon: 'i-lucide-circle-alert'
    })
}
</script>

<template>
  <section aria-labelledby="task-sub-tasks" class="space-y-2">
    <div class="flex items-center gap-2">
      <h2 id="task-sub-tasks" class="text-sm font-semibold">Sub-tasks</h2>
      <span v-if="list && list.total > 0" class="text-xs text-muted">
        {{ list.completed }} of {{ list.total }} completed
      </span>
    </div>
    <ul v-if="list && list.items.length > 0" class="space-y-1">
      <li v-for="item in list.items" :key="item.id">
        <NuxtLink
          :to="`/work/tasks/${encodeURIComponent(item.key)}`"
          class="kitman-task-sub-task flex min-h-8 items-center gap-2 rounded-md px-1 hover:bg-elevated"
        >
          <TaskStateIcon :state="item.state" />
          <span class="font-mono text-xs text-muted">{{ item.key }}</span>
          <span class="min-w-0 flex-1 truncate">{{ item.title }}</span>
          <TaskDeliveryChips v-if="item.delivery" :delivery="item.delivery" />
          <span v-if="item.team.id !== task.team.id" class="text-xs text-muted">{{ item.team.name }}</span>
        </NuxtLink>
      </li>
    </ul>
    <form class="flex items-center gap-2" @submit.prevent="add">
      <UIcon name="i-lucide-plus" class="size-4 shrink-0 text-muted" aria-hidden="true" />
      <UInput
        v-model="title"
        variant="ghost"
        class="flex-1"
        maxlength="240"
        :placeholder="`Add a sub-task in ${task.team.name}`"
        aria-label="New sub-task"
      />
      <UButton v-if="title.trim()" type="submit" label="Add" size="xs" color="neutral" variant="outline" :loading="saving" />
    </form>
  </section>
</template>
