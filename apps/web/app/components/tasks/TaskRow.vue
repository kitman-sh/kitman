<script setup lang="ts">
import { cannotStartWords } from '@kitman/core/start-needs'
import { waitingOnWords } from '@kitman/core/waiting-on'
import { useAtomValue } from '@effect/atom-vue'
import type { LatestTaskRuns } from '@kitman/core'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import type { TaskChange } from '~/utils/task-atoms'
import type { MenuRequest, RowMenu } from '~/utils/task-list-keys'
import { latestRunStatus } from '~/utils/task-runs'
import { priorities, priorityLabel, stateItem } from '~/utils/task-view'
import { teamAtom } from '~/utils/team-atoms'
import TaskAgentChip from './TaskAgentChip.vue'
import TaskAssigneeMenu from './TaskAssigneeMenu.vue'
import TaskDeliveryChips from './TaskDeliveryChips.vue'
import TaskLabelPicker from './TaskLabelPicker.vue'
import TaskLaunchDialog from './TaskLaunchDialog.vue'
import TaskLoopMenu from './TaskLoopMenu.vue'
import TaskPriorityIcon from './TaskPriorityIcon.vue'
import TaskStateIcon from './TaskStateIcon.vue'
import TaskTypePicker from './TaskTypePicker.vue'

const props = defineProps<{
  workspaceId: string
  task: TeamTask
  menuRequest?: MenuRequest | undefined
  opened?: boolean
  latestRun?: LatestTaskRuns['items'][number] | undefined
  /** Shows a checkbox, ticked when the row is selected. */
  selected?: boolean | undefined
  movable?: boolean
}>()

const emit = defineEmits<{
  open: [task: TeamTask, event: MouseEvent]
  change: [task: TeamTask, change: TaskChange]
  select: [task: TeamTask, range: boolean]
  move: [task: TeamTask]
}>()

const address = useAppAddress()

const team = useAtomValue(() => teamAtom(props.workspaceId)(props.task.team.id))

const detail = computed(() => readValue(readView(team.value)))

const people = computed(() => [...(detail.value?.members ?? []), ...(detail.value?.nonMembers ?? [])])

const states = computed(() => detail.value?.states ?? [props.task.state])

const menus = reactive<Record<RowMenu, boolean>>({
  state: false,
  priority: false,
  assignee: false,
  labels: false,
  type: false,
  run: false
})

const { start, finish, starting, ask } = useTaskRunStart(() => props.workspaceId)

const dialogOpen = computed({
  get: () => ask.value !== undefined,
  set: value => {
    if (!value) ask.value = undefined
  }
})

watch(
  () => props.menuRequest,
  request => {
    if (request?.taskId === props.task.id) menus[request.menu] = true
  }
)

const stateItems = computed(() => states.value.map(stateItem))

const priorityItems = priorities.map(item => ({ label: item.label, value: item.value, icon: item.icon }))

const assigneeName = computed(() =>
  props.task.assigneeId === undefined
    ? undefined
    : (people.value.find(person => person.id === props.task.assigneeId)?.name ?? 'Someone')
)

const firstLabel = computed(() => props.task.labels[0])

/** Each icon-only control's name, also shown as its tooltip. */
const controlNames = computed(() => {
  const { key, priority, state, type, labels } = props.task

  return {
    priority: `Priority of ${key}: ${priorityLabel(priority)}`,
    state: `State of ${key}: ${state.name}`,
    type: `Type of ${key}: ${type.name}`,
    labels: `Labels of ${key}: ${labels.map(label => label.name).join(', ') || 'none'}`,
    assignee: `Assignee of ${key}: ${assigneeName.value ?? 'nobody'}`
  }
})

const setState = (stateId: string) => {
  const state = states.value.find(candidate => candidate.id === stateId)

  if (state !== undefined && state.id !== props.task.state.id) emit('change', props.task, { kind: 'state', state })
}

const setPriority = (priority: TeamTask['priority']) => {
  if (priority !== props.task.priority) emit('change', props.task, { kind: 'priority', priority })
}

const setAssignee = (assigneeId: string | undefined) => {
  if (assigneeId === props.task.assigneeId) return

  emit('change', props.task, assigneeId === undefined ? { kind: 'assignee' } : { kind: 'assignee', assigneeId })
}

// `pe` too: the hidden arrow would keep its room.
const menuUi = { base: 'px-1.5 pe-1.5', trailing: 'hidden', content: 'min-w-48' }
</script>

<template>
  <li
    class="kitman-task-row"
    :class="{ 'kitman-task-row-opened': opened }"
    :data-task-row="task.id"
    :data-task-key="task.key"
  >
    <UCheckbox
      v-if="selected !== undefined"
      :model-value="selected"
      :aria-label="`Select ${task.key}`"
      class="kitman-task-select"
      @click="emit('select', task, $event.shiftKey)"
    />
    <USelectMenu
      v-model:open="menus.priority"
      class="kitman-task-row-priority"
      :model-value="task.priority"
      :items="priorityItems"
      value-key="value"
      :search-input="{ placeholder: 'Set Priority…' }"
      variant="ghost"
      size="xs"
      :ui="menuUi"
      :aria-label="controlNames.priority"
      :title="controlNames.priority"
      @update:model-value="setPriority($event as TeamTask['priority'])"
    >
      <TaskPriorityIcon :priority="task.priority" />
    </USelectMenu>
    <USelectMenu
      v-model:open="menus.state"
      class="kitman-task-row-state"
      :model-value="task.state.id"
      :items="stateItems"
      value-key="value"
      :search-input="{ placeholder: 'Move to…' }"
      variant="ghost"
      size="xs"
      :ui="menuUi"
      :aria-label="controlNames.state"
      :title="controlNames.state"
      @update:model-value="setState(String($event))"
    >
      <span class="kitman-task-state">
        <TaskStateIcon :state="task.state" />
        <span class="sr-only">{{ task.state.name }}</span>
      </span>
    </USelectMenu>
    <a
      :href="address.href(`/work/tasks/${encodeURIComponent(task.key)}`)"
      class="kitman-task-row-link"
      data-row-link
      :aria-current="opened ? 'true' : undefined"
      @click="emit('open', task, $event)"
    >
      <span class="kitman-task-key">{{ task.key }}</span>
      <span class="kitman-task-title">{{ task.title }}</span>
      <span v-if="task.waitingOn" class="kitman-label-chip">
        <UIcon name="i-lucide-hourglass" class="size-3" aria-hidden="true" />
        Waiting on {{ waitingOnWords(task.waitingOn) }}
      </span>
      <span v-if="task.cannotStart" class="kitman-label-chip">
        <UIcon name="i-lucide-circle-alert" class="size-3" aria-hidden="true" />
        Agents cannot start it: {{ cannotStartWords(task.cannotStart) }}
      </span>
      <TaskDeliveryChips v-if="task.delivery" :delivery="task.delivery" />
    </a>
    <TaskTypePicker
      v-model:open="menus.type"
      :workspace-id="workspaceId"
      :type-id="task.type.id"
      :aria-label="controlNames.type"
      :title="controlNames.type"
      variant="ghost"
      size="xs"
      class="kitman-task-row-type max-sm:hidden"
      :ui="menuUi"
      @change="type => emit('change', task, { kind: 'type', type })"
    >
      <span class="kitman-label-chip">
        <span class="kitman-label-dot" :style="{ background: task.type.color }" />
        <span class="kitman-task-row-chip-name">{{ task.type.name }}</span>
      </span>
    </TaskTypePicker>
    <TaskLabelPicker
      v-model:open="menus.labels"
      :workspace-id="workspaceId"
      :labels="task.labels"
      :aria-label="controlNames.labels"
      :title="controlNames.labels"
      variant="ghost"
      size="xs"
      class="kitman-task-row-labels"
      :ui="menuUi"
      @change="labels => emit('change', task, { kind: 'labels', labels })"
    >
      <span v-if="firstLabel" class="kitman-task-row-label-chips">
        <span class="kitman-label-chip">
          <span class="kitman-label-dot" :style="{ background: firstLabel.color }" />
          <span class="kitman-task-row-chip-name">{{ firstLabel.name }}</span>
        </span>
        <span v-if="task.labels.length > 1" class="kitman-task-row-label-more" aria-hidden="true">
          +{{ task.labels.length - 1 }}
        </span>
      </span>
      <UIcon v-else name="i-lucide-tag" class="kitman-task-row-placeholder size-4" />
    </TaskLabelPicker>
    <TaskAssigneeMenu
      v-model:open="menus.assignee"
      :workspace-id="workspaceId"
      :task="task"
      :people="people"
      :agent="latestRun?.agent"
      variant="ghost"
      size="xs"
      class="kitman-task-row-assignee"
      :ui="menuUi"
      :aria-label="controlNames.assignee"
      :title="controlNames.assignee"
      @assign="setAssignee"
    >
      <span class="kitman-task-assignee">
        <UAvatar v-if="assigneeName" :alt="assigneeName" size="xs" />
        <UIcon v-else name="i-lucide-circle-user-round" class="kitman-task-row-placeholder size-4" />
        <span class="sr-only">{{ assigneeName ?? 'Unassigned' }}</span>
      </span>
    </TaskAssigneeMenu>
    <span class="kitman-task-row-status">
      <TaskAgentChip v-if="latestRun?.agent" :task-key="task.key" :agent="latestRun.agent" compact />
      <NuxtLink
        v-else-if="latestRun"
        :to="`/runs/${encodeURIComponent(latestRun.runId)}`"
        class="kitman-task-row-run"
        :aria-label="latestRunStatus(task.key, latestRun.display).name"
        :title="latestRunStatus(task.key, latestRun.display).name"
      >
        <RunsRunStatusPill :status="latestRunStatus(task.key, latestRun.display)" compact />
      </NuxtLink>
    </span>
    <TaskLoopMenu
      v-model:open="menus.run"
      :workspace-id="workspaceId"
      :task="task"
      :movable="movable"
      @choose="loop => start(task, loop)"
      @move="emit('move', task)"
    >
      <UTooltip text="Start run or move…">
        <UButton
          icon="i-lucide-ellipsis"
          color="neutral"
          variant="ghost"
          size="xs"
          :loading="starting !== undefined"
          :aria-label="`Actions for ${task.key}: Start run or move…`"
        />
      </UTooltip>
    </TaskLoopMenu>
    <TaskLaunchDialog v-if="ask" v-model:open="dialogOpen" :workspace-id="workspaceId" :ask="ask" :send="finish" />
  </li>
</template>
