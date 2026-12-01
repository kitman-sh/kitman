<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { readValue, readView, undoneMessage } from '~/utils/kitman-atoms'
import { myWork } from '~/utils/my-work'
import {
  changeMyTasksAtom,
  myTasksAtom,
  myTasksPagesAtom,
  type MyTasksRelation,
  type TaskChange
} from '~/utils/task-atoms'
import TaskMoveModal from './TaskMoveModal.vue'
import TaskRow from './TaskRow.vue'
import TaskStateIcon from './TaskStateIcon.vue'

const props = defineProps<{
  workspaceId: string
  userId: string
  relation: MyTasksRelation
  openKey: string | undefined
  open: (task: TeamTask, event: MouseEvent) => void
  createBlocker: string | undefined
}>()

const emit = defineEmits<{ create: [] }>()

const empty: Record<MyTasksRelation, { readonly title: string; readonly description: string }> = {
  assigned: {
    title: 'Nothing is assigned to you',
    description: 'Tasks assigned to you show here grouped by state, open work first.'
  },
  created: {
    title: 'You have not made a Task yet',
    description: 'Tasks you create show here grouped by state, open work first.'
  },
  subscribed: {
    title: 'You follow no Tasks',
    description: 'Tasks you follow show here grouped by state, open work first.'
  }
}

const createAction = computed(() => ({
  label: 'New task', icon: 'i-lucide-plus',
  variant: 'soft' as const,
  disabled: props.createBlocker !== undefined,
  title: props.createBlocker,
  onClick: () => emit('create')
}))

const list = useAtomValue(() => myTasksAtom(props.workspaceId)(props.userId)(props.relation))

const view = computed(() => readView(list.value))

const pages = useLaterPages(
  () => myTasksPagesAtom(props.workspaceId)(props.relation),
  () => view.value
)

const tasks = computed(() => readValue(view.value)?.items ?? [])

const registry = injectRegistry()

const refresh = () => registry.refresh(myTasksAtom(props.workspaceId)(props.userId)(props.relation))

const write = useAtomSet(() => changeMyTasksAtom(props.workspaceId)(props.userId)(props.relation), {
  mode: 'promiseExit'
})

const toast = useToast()

const change = (task: TeamTask, taskChange: TaskChange) =>
  write({ task, change: taskChange }).then(exit => {
    if (Exit.isFailure(exit))
      toast.add({
        title: `${task.key} was not changed`,
        description: undoneMessage(exit.cause),
        color: 'error',
        icon: 'i-lucide-circle-alert'
      })
  })

const sections = computed(() => myWork(tasks.value))

const latestRun = useLatestTaskRuns(
  () => props.workspaceId,
  () => tasks.value
)

const listElement = useTemplateRef<HTMLElement>('list')

const moving = ref<TeamTask>()

const moveOpen = computed({
  get: () => moving.value !== undefined,
  set: value => {
    if (!value) moving.value = undefined
  }
})

const { menuRequest } = useTaskListKeys(listElement, {
  move: taskId => (moving.value = tasks.value.find(task => task.id === taskId))
})
</script>

<template>
  <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Tasks">
    <USkeleton v-for="index in 6" :key="index" class="h-9" />
  </div>
  <UAlert
    v-else-if="view.state === 'failed'"
    color="error"
    variant="soft"
    icon="i-lucide-circle-alert"
    title="Tasks could not be read"
    :description="view.message"
    :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
  />
  <div v-else class="space-y-4">
    <UAlert
      v-if="view.state === 'stale'"
      color="warning"
      variant="soft"
      icon="i-lucide-cloud-off"
      title="Showing Tasks as last read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
    />
    <UEmpty
      v-if="sections.length === 0"
      icon="i-lucide-list-checks"
      :title="empty[relation].title"
      :description="empty[relation].description"
      :actions="[createAction]"
    />
    <div
      v-else
      ref="list"
      class="kitman-task-list kitman-my-work-list"
      :aria-busy="view.state === 'ready' && view.refreshing"
    >
      <section v-for="(section, index) in sections" :key="section.id" :aria-labelledby="`my-work-group-${index}`">
        <component :is="section.folded ? 'details' : 'div'" class="kitman-task-fold">
          <component :is="section.folded ? 'summary' : 'div'">
            <h2 :id="`my-work-group-${index}`" class="kitman-task-group">
              <UIcon v-if="section.folded" name="i-lucide-chevron-right" class="kitman-task-fold-icon" />
              <TaskStateIcon :state="section.state" />
              <span>{{ section.state.name }}</span>
              <span class="text-muted">{{ section.tasks.length }}</span>
            </h2>
          </component>
          <ol>
            <TaskRow
              v-for="task in section.tasks"
              :key="task.id"
              :workspace-id="workspaceId"
              :task="task"
              :menu-request="menuRequest"
              :latest-run="latestRun(task.id)"
              :opened="task.key === openKey"
              movable
              @open="open"
              @change="change"
              @move="task => (moving = task)"
            />
          </ol>
        </component>
      </section>
      <div v-if="pages.nextCursor.value">
        <UButton label="Load more" color="neutral" variant="outline" :loading="pages.loading.value" @click="pages.loadMore" />
      </div>
    </div>
    <TaskMoveModal v-if="moving" v-model:open="moveOpen" :workspace-id="workspaceId" :task="moving" />
  </div>
</template>
