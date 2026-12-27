<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { readInTurn, readValue, readView } from '~/utils/kitman-atoms'
import { newTaskBlocker } from '~/utils/new-task-blocker'
import { ownWorkingRuns } from '~/utils/my-work'
import { isRunListChange, workingRunsAtom } from '~/utils/run-list'
import type { MyTasksRelation } from '~/utils/task-atoms'
import { taskListShortcuts } from '~/utils/task-list-keys'
import { teamsAtom } from '~/utils/team-atoms'
import MyRuns from './MyRuns.vue'
import MyTaskList from './MyTaskList.vue'
import TaskCreateModal from './TaskCreateModal.vue'
import TaskShortcuts from './TaskShortcuts.vue'
import TaskSplit from './TaskSplit.vue'

const props = defineProps<{ workspaceId: string; userId: string }>()

const lists = [
  { label: 'Assigned', value: 'assigned', slot: 'assigned' },
  { label: 'Created', value: 'created', slot: 'created' },
  { label: 'Subscribed', value: 'subscribed', slot: 'subscribed' }
] as const

type MyWorkTab = MyTasksRelation | 'runs'

const route = useRoute()

const router = useRouter()

const tab = computed<MyWorkTab>({
  get: () =>
    route.query.list === 'runs' ? 'runs' : (lists.find(item => item.value === route.query.list)?.value ?? 'assigned'),
  set: value => router.replace({ query: { ...route.query, list: value === 'assigned' ? undefined : value } })
})

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const openTaskKey = useOpenTaskKey()

const firstTeamId = computed(() => readValue(readView(teams.value))?.items[0]?.id ?? '')

const runs = useAtomValue(() => workingRunsAtom(props.workspaceId)(props.userId))

const runsView = computed(() => readView(runs.value))

const registry = injectRegistry()

const refreshRuns = () => void readInTurn(registry, workingRunsAtom(props.workspaceId)(props.userId))

useRunScopeLive({
  workspaceId: computed(() => props.workspaceId),
  teamId: computed(() => undefined),
  changed: isRunListChange,
  refresh: refreshRuns,
  attached: refreshRuns
})

const ownRuns = computed(() => ownWorkingRuns(readValue(runsView.value)?.items ?? [], props.userId))

const moreRuns = computed(() => readValue(runsView.value)?.next !== undefined)

const tabs = computed(() => [
  ...lists,
  {
    label: 'Runs',
    value: 'runs',
    slot: 'runs',
    badge: ownRuns.value.length === 0 ? undefined : `${ownRuns.value.length}${moreRuns.value ? '+' : ''}`
  }
])

const createOpen = ref(false)

const shortcutsOpen = ref(false)

useTaskListKeys(ref(null), {
  create: () => {
    if (firstTeamId.value) createOpen.value = true
  },
  help: () => (shortcutsOpen.value = true)
})

const shortcuts = computed(() =>
  taskListShortcuts.filter(shortcut =>
    tab.value === 'runs' ? shortcut.command === 'create' || shortcut.command === 'help' : shortcut.command !== 'select'
  )
)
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
          <UButton icon="i-lucide-plus" :variant="openTaskKey === undefined ? 'solid' : 'soft'" :disabled="!firstTeamId" :title="newTaskBlocker(readView(teams))" label="New task" @click="createOpen = true" />
        </CommonShortcutTip>
      </div>
    </header>

    <!-- One pane outside the tabs, so a switch of tab keeps the open Task and its drafts. -->
    <TaskSplit v-slot="{ open, openKey: paneKey }" :workspace-id="workspaceId">
      <CommonPageTabs v-model="tab" label="My work" :items="tabs" content>
        <template v-for="item in lists" :key="item.value" #[item.slot]>
          <MyTaskList
            :workspace-id="workspaceId"
            :user-id="userId"
            :relation="item.value"
            :open-key="paneKey"
            :open="open"
            :create-blocker="firstTeamId ? undefined : newTaskBlocker(readView(teams))"
            @create="createOpen = true"
          />
        </template>
        <template #runs>
          <MyRuns :view="runsView" :runs="ownRuns" :more="moreRuns" @retry="refreshRuns" />
        </template>
      </CommonPageTabs>
    </TaskSplit>

    <TaskCreateModal v-if="firstTeamId" v-model:open="createOpen" :workspace-id="workspaceId" :team-id="firstTeamId" />
    <TaskShortcuts v-model:open="shortcutsOpen" :shortcuts="shortcuts" />
  </div>
</template>
