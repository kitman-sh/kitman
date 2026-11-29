<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { readValue, readView, undoneMessage } from '~/utils/kitman-atoms'
import { myWork } from '~/utils/my-work'
import { isRunListChange, runListRow, workingRunsAtom } from '~/utils/run-list'
import {
  changeMyTasksAtom,
  myTasksAtom,
  myTasksPagesAtom,
  type MyTasksRelation,
  type TaskChange
} from '~/utils/task-atoms'
import { taskListShortcuts } from '~/utils/task-list-keys'
import { teamsAtom } from '~/utils/team-atoms'
import TaskCreateModal from './TaskCreateModal.vue'
import TaskMoveModal from './TaskMoveModal.vue'
import TaskRow from './TaskRow.vue'
import TaskShortcuts from './TaskShortcuts.vue'
import TaskSplit from './TaskSplit.vue'
import TaskStateIcon from './TaskStateIcon.vue'

const props = defineProps<{ workspaceId: string; userId: string }>()

const lists = [
  { label: 'Assigned', value: 'assigned' },
  { label: 'Created', value: 'created' },
  { label: 'Subscribed', value: 'subscribed' }
] as const

const emptyTitle: Record<MyTasksRelation, string> = {
  assigned: 'Nothing is assigned to you',
  created: 'You have not made a Task yet',
  subscribed: 'You follow no Tasks'
}

const route = useRoute()

const router = useRouter()

const relation = computed<MyTasksRelation>({
  get: () => lists.find(item => item.value === route.query.list)?.value ?? 'assigned',
  set: value => router.replace({ query: { ...route.query, list: value === 'assigned' ? undefined : value } })
})

const list = useAtomValue(() => myTasksAtom(props.workspaceId)(props.userId)(relation.value))

const view = computed(() => readView(list.value))

const pages = useLaterPages(
  () => myTasksPagesAtom(props.workspaceId)(relation.value),
  () => view.value
)

const tasks = computed(() => readValue(view.value)?.items ?? [])

const registry = injectRegistry()

const refresh = () => registry.refresh(myTasksAtom(props.workspaceId)(props.userId)(relation.value))

const write = useAtomSet(() => changeMyTasksAtom(props.workspaceId)(props.userId)(relation.value), {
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

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const firstTeamId = computed(() => readValue(readView(teams.value))?.items[0]?.id ?? '')

const runs = useAtomValue(() => workingRunsAtom(props.workspaceId)(props.userId))

const runsView = computed(() => readView(runs.value))

const refreshRuns = () => registry.refresh(workingRunsAtom(props.workspaceId)(props.userId))

useRunScopeLive({
  workspaceId: computed(() => props.workspaceId),
  teamId: computed(() => undefined),
  changed: isRunListChange,
  refresh: refreshRuns
})

const sections = computed(() => myWork(tasks.value, readValue(runsView.value)?.items ?? [], props.userId))

const stateSections = computed(() => sections.value.flatMap(section => (section.kind === 'state' ? [section] : [])))

const ownRuns = computed(() => sections.value.flatMap(section => (section.kind === 'runs' ? section.runs : [])))

const now = useNow({ interval: 30_000 })

const latestRun = useLatestTaskRuns(
  () => props.workspaceId,
  () => tasks.value
)

const createOpen = ref(false)

const shortcutsOpen = ref(false)

const listElement = useTemplateRef<HTMLElement>('list')

const moving = ref<TeamTask>()

const moveOpen = computed({
  get: () => moving.value !== undefined,
  set: value => {
    if (!value) moving.value = undefined
  }
})

const { menuRequest } = useTaskListKeys(listElement, {
  create: () => (createOpen.value = true),
  help: () => (shortcutsOpen.value = true),
  move: taskId => (moving.value = tasks.value.find(task => task.id === taskId))
})

const shortcuts = taskListShortcuts.filter(shortcut => shortcut.command !== 'select')
</script>

<template>
  <div class="kitman-task-view space-y-4">
    <header class="kitman-page-heading">
      <div>
        <h1>My work</h1>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <UButton
          icon="i-lucide-keyboard"
          color="neutral"
          variant="ghost"
          aria-label="Keyboard shortcuts"
          @click="shortcutsOpen = true"
        />
        <CommonShortcutTip text="New task" :keys="['c']">
          <UButton icon="i-lucide-plus" :disabled="!firstTeamId" label="New task" @click="createOpen = true" />
        </CommonShortcutTip>
      </div>
    </header>

    <CommonPageTabs v-model="relation" label="My work" :items="lists" />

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
    <template v-else>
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
        :title="emptyTitle[relation]"
        description="Tasks assigned to you, and Runs you started, show here grouped by state."
      />
      <TaskSplit v-else v-slot="{ open, openKey }" :workspace-id="workspaceId">
        <div ref="list" class="kitman-task-list" :aria-busy="view.state === 'ready' && view.refreshing">
          <section v-for="section in stateSections" :key="section.state.id" :aria-labelledby="`my-work-${section.state.id}`">
            <h2 :id="`my-work-${section.state.id}`" class="kitman-task-group">
              <TaskStateIcon :state="section.state" />
              <span>{{ section.state.name }}</span>
              <span class="text-muted">{{ section.tasks.length }}</span>
            </h2>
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
          </section>
          <div v-if="pages.nextCursor.value">
            <UButton label="Load more" color="neutral" variant="outline" :loading="pages.loading.value" @click="pages.loadMore" />
          </div>
          <section v-if="ownRuns.length > 0" aria-labelledby="my-work-runs">
            <h2 id="my-work-runs" class="kitman-task-group">
              <span>Your Runs still working</span>
              <span class="text-muted">{{ ownRuns.length }}</span>
            </h2>
            <RunsRunTable
              :rows="ownRuns.map(item => runListRow(item, now))"
              labelledby="my-work-runs"
              :busy="runsView.state === 'ready' && runsView.refreshing"
            />
          </section>
          <UAlert
            v-if="runsView.state === 'failed'"
            color="error"
            variant="soft"
            icon="i-lucide-circle-alert"
            title="Your Runs could not be read"
            :description="runsView.message"
            :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refreshRuns }]"
          />
        </div>
      </TaskSplit>
    </template>

    <TaskCreateModal v-if="firstTeamId" v-model:open="createOpen" :workspace-id="workspaceId" :team-id="firstTeamId" />
    <TaskShortcuts v-model:open="shortcutsOpen" :shortcuts="shortcuts" />
    <TaskMoveModal v-if="moving" v-model:open="moveOpen" :workspace-id="workspaceId" :task="moving" />
  </div>
</template>
