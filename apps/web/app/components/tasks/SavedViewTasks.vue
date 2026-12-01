<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { SavedView, TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { readValue, readView, undoneMessage } from '~/utils/kitman-atoms'
import { newTaskBlocker } from '~/utils/new-task-blocker'
import {
  changeSavedViewTasksAtom,
  savedViewAtom,
  savedViewPagesAtom,
  savedViewTasksAtom,
  updateSavedViewAtom
} from '~/utils/saved-view-atoms'
import type { TaskChange } from '~/utils/task-atoms'
import { groupRows, presetQuery, readQueryParam, savedViewPath, type TaskQuery } from '~/utils/task-query'
import { readRouteString } from '~~/shared/types/route-state'
import { teamsAtom } from '~/utils/team-atoms'
import SavedViewModal from './SavedViewModal.vue'
import SavedViewStar from './SavedViewStar.vue'
import TaskCreateModal from './TaskCreateModal.vue'
import TaskMoveModal from './TaskMoveModal.vue'
import TaskQueryBar from './TaskQueryBar.vue'
import TaskRow from './TaskRow.vue'
import TaskShortcuts from './TaskShortcuts.vue'
import TaskSplit from './TaskSplit.vue'
import TaskStateIcon from './TaskStateIcon.vue'
import TeamQueryBoard from './TeamQueryBoard.vue'

/** A Saved View that names no single Team, across the Workspace's Teams, with the Team view's toolbar. */
const props = defineProps<{ workspaceId: string; viewId: string }>()

const route = useRoute()

const router = useRouter()

const saved = useAtomValue(() => savedViewAtom(props.workspaceId)(props.viewId))

const savedView = computed(() => readValue(readView(saved.value)))

const request = computed(() => readRouteString(route.query, 'q') || '')

/** The address bar's edit of the view's query, else the view's own. */
const query = computed<TaskQuery>({
  get: () => readQueryParam(request.value || undefined) ?? savedView.value?.query ?? presetQuery('all'),
  set: next => {
    const written = JSON.stringify(next)

    void router.replace({
      query: { ...route.query, q: written === JSON.stringify(savedView.value?.query) ? undefined : written }
    })
  }
})

const changedView = computed(() => request.value !== '')

const board = computed(() => query.value.layout === 'board')

const list = useAtomValue(() => savedViewTasksAtom(props.workspaceId)(props.viewId)(request.value))

const view = computed(() => readView(list.value))

const registry = injectRegistry()

const refresh = () => registry.refresh(savedViewTasksAtom(props.workspaceId)(props.viewId)(request.value))

const toast = useToast()

const pages = useLaterPages(
  () => savedViewPagesAtom(props.viewId)(request.value),
  () => view.value
)

const groupLabel = useGroupLabel(() => props.workspaceId)

const groups = computed(() =>
  groupRows(readValue(view.value)?.items ?? [], query.value.grouping).map(group => ({
    ...group,
    // SAFETY: groupRows never makes an empty group.
    first: group.tasks[0] as TeamTask
  }))
)

const listed = computed(() => groups.value.flatMap(group => group.tasks))

const write = useAtomSet(() => changeSavedViewTasksAtom(props.workspaceId)(props.viewId)(request.value), {
  mode: 'promiseExit'
})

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

const latestRun = useLatestTaskRuns(
  () => props.workspaceId,
  () => listed.value
)

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const teamList = computed(() => readValue(readView(teams.value))?.items ?? [])

const updateView = useAtomAction(updateSavedViewAtom)

const saveToView = () => {
  if (query.value === undefined) return

  return updateView
    .run({ workspaceId: props.workspaceId, viewId: props.viewId, change: { query: query.value } })
    .then(updated => {
      if (updated) void router.replace({ query: { ...route.query, q: undefined } })
      else toast.add({ title: 'The view was not updated', description: updateView.failure.value, color: 'error' })
    })
}

const saveOpen = ref(false)

const opened = (created: SavedView) => router.push(savedViewPath(created, teamList.value))

const shortcutsOpen = ref(false)

const moving = ref<TeamTask>()

const moveOpen = computed({
  get: () => moving.value !== undefined,
  set: value => {
    if (!value) moving.value = undefined
  }
})

const listElement = useTemplateRef<HTMLElement>('list')

const createOpen = ref(false)

const openTaskKey = useOpenTaskKey()

const firstTeamId = computed(() => teamList.value[0]?.id ?? '')

const discardChanges = () => router.replace({ query: { ...route.query, q: undefined } })

const emptyAction = computed(() =>
  changedView.value
    ? { label: 'Discard changes', icon: 'i-lucide-x', color: 'neutral' as const, variant: 'outline' as const, onClick: discardChanges }
    : {
        label: 'New task', icon: 'i-lucide-plus',
        variant: 'soft' as const,
        disabled: !firstTeamId.value,
        title: newTaskBlocker(readView(teams.value)),
        onClick: () => (createOpen.value = true)
      }
)

const { menuRequest } = useTaskListKeys(listElement, {
  create: () => (createOpen.value = true),
  help: () => (shortcutsOpen.value = true),
  move: taskId => (moving.value = listed.value.find(task => task.id === taskId))
})
</script>

<template>
  <div class="kitman-task-view space-y-4">
    <header class="kitman-page-head">
      <CommonBreadcrumbs :items="[{ label: 'Views', to: '/work/views' }, { label: savedView?.name ?? 'Saved view' }]" />
      <div class="kitman-page-heading">
        <h1>{{ savedView?.name ?? 'Saved view' }}</h1>
        <div class="flex shrink-0 items-center gap-1">
          <SavedViewStar v-if="savedView" :workspace-id="workspaceId" :view="savedView" />
          <UTooltip text="Keyboard shortcuts">
            <UButton
              icon="i-lucide-keyboard"
              color="neutral"
              variant="ghost"
              size="sm"
              aria-label="Keyboard shortcuts"
              @click="shortcutsOpen = true"
            />
          </UTooltip>
          <CommonShortcutTip text="New task" :keys="['c']">
            <UButton icon="i-lucide-plus" size="sm" :variant="openTaskKey === undefined ? 'solid' : 'soft'" :disabled="!firstTeamId" :title="newTaskBlocker(readView(teams))" label="New task" @click="createOpen = true" />
          </CommonShortcutTip>
        </div>
      </div>
    </header>

    <div v-if="changedView" class="flex flex-wrap items-center gap-2 text-sm">
      <UIcon name="i-lucide-bookmark" class="size-4 text-muted" />
      <span class="font-medium">Changed since saved</span>
      <UButton label="Update view" size="xs" variant="soft" :loading="updateView.pending.value" @click="saveToView" />
      <UButton
        label="Discard changes"
        size="xs"
        color="neutral"
        variant="ghost"
        icon="i-lucide-x"
        @click="discardChanges"
      />
    </div>

    <TaskQueryBar v-if="savedView" v-model:query="query" :workspace-id="workspaceId">
      <UButton
        label="Save as new view"
        icon="i-lucide-star"
        size="sm"
        color="neutral"
        variant="ghost"
        @click="saveOpen = true"
      />
    </TaskQueryBar>

    <template v-if="board">
      <section v-for="team in teamList" :key="team.id" class="space-y-2" :aria-labelledby="`board-${team.id}`">
        <h2 :id="`board-${team.id}`" class="kitman-task-group">{{ team.name }}</h2>
        <TeamQueryBoard
          :workspace-id="workspaceId"
          :team-id="team.id"
          :request="JSON.stringify(query)"
          :ordering="query.ordering"
        >
          <template #empty>
            <p class="px-2 text-sm text-muted">No Tasks match</p>
          </template>
        </TeamQueryBoard>
      </section>
    </template>
    <div v-else-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Tasks">
      <USkeleton v-for="index in 6" :key="index" class="h-9" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="This view could not be read"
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
        v-if="groups.length === 0"
        icon="i-lucide-list-checks"
        title="No Tasks match"
        description="No Task matches this View's filters yet."
        :actions="[emptyAction]"
      />
      <TaskSplit v-else v-slot="{ open, openKey }" :workspace-id="workspaceId">
        <div ref="list" class="kitman-task-list" :aria-busy="view.state === 'ready' && view.refreshing">
          <section v-for="group in groups" :key="group.key" :aria-labelledby="`group-${group.key}`">
            <h2 :id="`group-${group.key}`" class="kitman-task-group">
              <TaskStateIcon v-if="query.grouping === 'state'" :state="group.first.state" />
              <span>{{ groupLabel(query.grouping, group.key, group.first) }}</span>
              <span class="text-muted">{{ group.tasks.length }}</span>
            </h2>
            <ol>
              <TaskRow
                v-for="task in group.tasks"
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
          <div v-if="pages.nextCursor.value" class="pt-3">
            <UButton label="Load more" color="neutral" variant="outline" :loading="pages.loading.value" @click="pages.loadMore" />
          </div>
        </div>
      </TaskSplit>
    </template>

    <TaskCreateModal v-if="firstTeamId" v-model:open="createOpen" :workspace-id="workspaceId" :team-id="firstTeamId" />
    <TaskShortcuts v-model:open="shortcutsOpen" />
    <TaskMoveModal v-if="moving" v-model:open="moveOpen" :workspace-id="workspaceId" :task="moving" />
    <SavedViewModal
      v-model:open="saveOpen"
      :workspace-id="workspaceId"
      :query="query"
      :name="savedView ? `${savedView.name} copy` : undefined"
      @saved="opened"
    />
  </div>
</template>
