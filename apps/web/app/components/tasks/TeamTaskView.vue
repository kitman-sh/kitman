<script setup lang="ts">
import { AsyncResult, Atom, injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { KitmanClientError, SavedView, TeamList, TeamTask, TeamTaskList } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { readValue, readView, undoneMessage } from '~/utils/kitman-atoms'
import { savedViewAtom, updateSavedViewAtom } from '~/utils/saved-view-atoms'
import {
  changeTeamTasksAtom,
  teamTasksAtom,
  teamTasksPagesAtom,
  type TaskChange,
  type TeamTasksRequest
} from '~/utils/task-atoms'
import { select, type Selection } from '~/utils/task-list-keys'
import { groupRows, presetQuery, queryParam, readQueryParam, type TaskListTab, type TaskQuery } from '~/utils/task-query'
import { readRouteString } from '~~/shared/types/route-state'
import { normalizeRouteQuery } from '~/utils/route-query'
import TriageQueue from '~/components/triage/TriageQueue.vue'
import SavedViewModal from './SavedViewModal.vue'
import SavedViewStar from './SavedViewStar.vue'
import TaskBatchBar from './TaskBatchBar.vue'
import TaskQueryBar from './TaskQueryBar.vue'
import TaskCreateModal from './TaskCreateModal.vue'
import TaskMoveModal from './TaskMoveModal.vue'
import TaskRow from './TaskRow.vue'
import TaskShortcuts from './TaskShortcuts.vue'
import TaskSplit from './TaskSplit.vue'
import TaskStateIcon from './TaskStateIcon.vue'
import TeamQueryBoard from './TeamQueryBoard.vue'

const props = defineProps<{ workspaceId: string; team: TeamList['items'][number] }>()

const tabs = [
  { label: 'Active', value: 'active' },
  { label: 'Backlog', value: 'backlog' },
  { label: 'All', value: 'all' },
  { label: 'Triage', value: 'triage' }
] as const

/** Triage is reached from the sidebar, so only the list's own tabs show here. */
const listTabs = tabs.filter(item => item.value !== 'triage')

const route = useRoute()

const router = useRouter()

const tab = computed<(typeof tabs)[number]['value']>({
  get: () => tabs.find(item => item.value === route.query.tab)?.value ?? 'active',
  set: value => router.replace({ query: { ...route.query, tab: value === 'active' ? undefined : value, q: undefined } })
})

/** The Triage tab is its own queue; the list stays on Active behind it. */
const listTab = computed<TaskListTab>(() => (tab.value === 'triage' ? 'active' : tab.value))

const idleList = Atom.make(AsyncResult.initial<TeamTaskList, KitmanClientError>(true))

const viewId = computed(() => readRouteString(route.query, 'view') || undefined)

const openView = useAtomValue(() => savedViewAtom(props.workspaceId)(viewId.value ?? ''))

const savedView = computed(() => (viewId.value === undefined ? undefined : readValue(readView(openView.value))))

const ownQuery = computed(() =>
  readQueryParam(readRouteString(route.query, 'q') || undefined)
)

/** The address bar's query, else the open Saved View's, else the tab's. */
const query = computed<TaskQuery>({
  get: () => ownQuery.value ?? savedView.value?.query ?? presetQuery(listTab.value),
  set: next =>
    router.replace({
      query: {
        ...route.query,
        q: JSON.stringify(next) === JSON.stringify(savedView.value?.query) ? undefined : queryParam(next, listTab.value)
      }
    })
})

const request = computed<TeamTasksRequest>(() =>
  JSON.stringify(query.value) === JSON.stringify(presetQuery(listTab.value)) ? listTab.value : JSON.stringify(query.value)
)

const board = computed(() => query.value.layout === 'board')

const openTaskKey = useOpenTaskKey()

/** Triage opens its Task beside the queue at any width. */
const taskOpen = computed(() =>
  tab.value === 'triage' ? normalizeRouteQuery(route.query).task !== undefined : openTaskKey.value !== undefined
)

const teamPath = computed(() => `/work/teams/${encodeURIComponent(props.team.key)}`)

const pageName = computed(() => (tab.value === 'triage' ? 'Triage' : board.value ? 'Board' : 'Tasks'))

/** Only the layout on show is read; the board reads its own. */
const list = useAtomValue(() =>
  board.value ? idleList : teamTasksAtom(props.workspaceId)(props.team.id)(request.value)
)

const registry = injectRegistry()

const refresh = () => registry.refresh(teamTasksAtom(props.workspaceId)(props.team.id)(request.value))

const view = computed(() => readView(list.value))

const page = computed(() => readValue(readView(list.value)))

const toast = useToast()

const pages = useLaterPages(
  () => teamTasksPagesAtom(props.team.id)(request.value),
  () => view.value
)

const groupLabel = useGroupLabel(() => props.workspaceId)

const groups = computed(() =>
  page.value === undefined
    ? []
    : groupRows(page.value.items, query.value.grouping).map(group => ({
        ...group,
        // SAFETY: groupRows never makes an empty group.
        first: group.tasks[0] as TeamTask
      }))
)

const write = useAtomSet(() => changeTeamTasksAtom(props.workspaceId)(props.team.id)(request.value), {
  mode: 'promiseExit'
})

const saveOpen = ref(false)

const updateView = useAtomAction(updateSavedViewAtom)

const changedView = computed(
  () => savedView.value !== undefined && JSON.stringify(savedView.value.query) !== JSON.stringify(query.value)
)

const saveToView = () => {
  if (savedView.value === undefined) return

  return updateView
    .run({ workspaceId: props.workspaceId, viewId: savedView.value.id, change: { query: query.value } })
    .then(updated => {
      if (updated) void router.replace({ query: { ...route.query, q: undefined } })
      else toast.add({ title: 'The view was not updated', description: updateView.failure.value, color: 'error' })
    })
}

const opened = (saved: SavedView) => router.replace({ query: { ...route.query, view: saved.id, q: undefined } })

const closeView = () => router.replace({ query: { ...route.query, view: undefined, q: undefined } })

/** Shows the change at once; a refused one is rolled back and its error shown. */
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
  () => groups.value.flatMap(group => group.tasks)
)

const createOpen = ref(false)

const shortcutsOpen = ref(false)

const listed = computed(() => groups.value.flatMap(group => group.tasks))

const selection = ref<Selection>({ ids: new Set(), anchor: undefined })

watch(request, () => {
  selection.value = { ids: new Set(), anchor: undefined }
})

const toggle = (taskId: string, range: boolean) => {
  selection.value = select(
    listed.value.map(task => task.id),
    selection.value,
    taskId,
    range
  )
}

const selectedTasks = computed(() => listed.value.filter(task => selection.value.ids.has(task.id)))

const moving = ref<TeamTask>()

const moveOpen = computed({
  get: () => moving.value !== undefined,
  set: value => {
    if (!value) moving.value = undefined
  }
})

const listElement = useTemplateRef<HTMLElement>('list')

const { menuRequest } = useTaskListKeys(listElement, {
  create: () => (createOpen.value = true),
  help: () => (shortcutsOpen.value = true),
  move: taskId => (moving.value = listed.value.find(task => task.id === taskId)),
  select: toggle
})

/** Whether the query narrows the tab's own, whichever layout shows it. */
const narrowed = computed(
  () => JSON.stringify({ ...query.value, layout: 'list' }) !== JSON.stringify(presetQuery(listTab.value))
)

const clearFilters = () =>
  router.replace({
    query: {
      ...route.query,
      q: queryParam({ ...presetQuery(listTab.value), layout: query.value.layout }, listTab.value),
      view: undefined
    }
  })

const emptyAction = computed(() =>
  narrowed.value
    ? { label: 'Clear filters', icon: 'i-lucide-filter-x', color: 'neutral' as const, variant: 'outline' as const, onClick: clearFilters }
    : { label: 'New task', icon: 'i-lucide-plus', variant: 'soft' as const, onClick: () => (createOpen.value = true) }
)

const emptyTitle = computed(() => {
  if (narrowed.value) return 'No Tasks match'

  return { active: 'Nothing in progress or up next', backlog: 'The backlog is empty', all: 'No Tasks yet' }[listTab.value]
})
</script>

<template>
  <div class="kitman-task-view space-y-4">
    <header class="kitman-page-head">
      <CommonBreadcrumbs :items="[{ label: team.name, to: teamPath }, { label: pageName }]" />
      <div class="kitman-page-heading">
        <h1>{{ pageName }}</h1>
        <div class="flex shrink-0 items-center gap-1">
          <UButton
            v-if="tab === 'triage'"
            :to="`${teamPath}/settings`"
            icon="i-lucide-sliders-horizontal"
            label="Triage rules"
            color="neutral"
            variant="ghost"
            size="sm"
          />
          <UTooltip v-else :text="`${team.name} settings`">
            <UButton
              :to="`${teamPath}/settings`"
              icon="i-lucide-settings"
              color="neutral"
              variant="ghost"
              size="sm"
              :aria-label="`${team.name} settings`"
            />
          </UTooltip>
          <UTooltip v-if="tab !== 'triage'" text="Keyboard shortcuts">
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
            <UButton icon="i-lucide-plus" size="sm" :variant="taskOpen ? 'soft' : 'solid'" label="New task" @click="createOpen = true" />
          </CommonShortcutTip>
        </div>
      </div>
    </header>

    <div v-if="viewId && tab !== 'triage'" class="flex flex-wrap items-center gap-2 text-sm">
      <UIcon name="i-lucide-bookmark" class="size-4 text-muted" aria-hidden="true" />
      <span class="font-medium">{{ savedView?.name ?? 'Saved view' }}</span>
      <SavedViewStar v-if="savedView" :workspace-id="workspaceId" :view="savedView" />
      <UButton
        v-if="changedView"
        label="Update view"
        size="xs"
        variant="soft"
        :loading="updateView.pending.value"
        @click="saveToView"
      />
      <UButton label="Close view" size="xs" color="neutral" variant="ghost" icon="i-lucide-x" @click="closeView" />
    </div>

    <TaskQueryBar
      v-if="tab !== 'triage'"
      v-model:query="query"
      :workspace-id="workspaceId"
      :team-id="team.id"
      :tab-conditions="savedView ? undefined : presetQuery(listTab).filter.conditions"
    >
      <template #lead>
        <CommonFilterChips v-model="tab" label="Show" :items="listTabs" />
      </template>
      <UButton
        :label="savedView ? 'Save as new view' : 'Save view'"
        icon="i-lucide-star"
        size="sm"
        color="neutral"
        variant="ghost"
        @click="saveOpen = true"
      />
    </TaskQueryBar>
    <p v-if="board && tab !== 'triage'" class="kitman-board-hint">
      Drag a card to another lane, or choose a lane from the arrow button on the card.
    </p>

    <TriageQueue v-if="tab === 'triage'" :workspace-id="workspaceId" :team-id="team.id" />
    <TeamQueryBoard
      v-else-if="board"
      :workspace-id="workspaceId"
      :team-id="team.id"
      :request="request"
      :ordering="query.ordering"
    >
      <template #empty>
        <UEmpty
          icon="i-lucide-square-kanban"
          :title="narrowed ? emptyTitle : 'This board has no Tasks yet'"
          description="Create one, or move a Task to Ready for agents to hand it off."
          :actions="[emptyAction]"
        />
      </template>
    </TeamQueryBoard>
    <div v-else-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Tasks">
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
        v-if="groups.length === 0"
        icon="i-lucide-list-checks"
        :title="emptyTitle"
        :description="`New ${team.name} Tasks land here. Agents pick up Tasks moved to Ready for agents.`"
        :actions="[emptyAction]"
      />
      <TaskSplit v-else v-slot="{ open, openKey }" :workspace-id="workspaceId">
        <div ref="list" class="kitman-task-list" :aria-busy="view.state === 'ready' && view.refreshing">
          <TaskBatchBar
            v-if="selectedTasks.length > 0"
            :workspace-id="workspaceId"
            :team-id="team.id"
            :tasks="selectedTasks"
            @clear="selection = { ids: new Set(), anchor: undefined }"
          />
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
                :selected="selection.ids.has(task.id)"
                movable
                @open="open"
                @change="change"
                @select="(task, range) => toggle(task.id, range)"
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

    <TaskCreateModal
      v-model:open="createOpen"
      :workspace-id="workspaceId"
      :team-id="team.id"
      :from-triage="tab === 'triage'"
    />
    <TaskShortcuts v-model:open="shortcutsOpen" />
    <TaskMoveModal v-if="moving" v-model:open="moveOpen" :workspace-id="workspaceId" :task="moving" />
    <SavedViewModal
      v-model:open="saveOpen"
      :workspace-id="workspaceId"
      :team-id="team.id"
      :team-name="team.name"
      :query="query"
      :name="savedView ? `${savedView.name} copy` : undefined"
      @saved="opened"
    />
  </div>
</template>
