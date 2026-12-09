<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { keyIsTaken } from '~/composables/use-task-list-keys'
import { missionsAtom } from '~/utils/missions'
import { readValue, readView } from '~/utils/kitman-atoms'
import { repositoriesAtom, type TaskChange, type TaskChangeOutcome } from '~/utils/task-atoms'
import { assigneeShown, planProperties, priorities, stateItem } from '~/utils/task-view'
import { teamAtom } from '~/utils/team-atoms'
import TaskAgentChip from './TaskAgentChip.vue'
import TaskAssigneeMenu from './TaskAssigneeMenu.vue'
import TaskLabelChips from './TaskLabelChips.vue'
import TaskLabelPicker from './TaskLabelPicker.vue'
import TaskTypeChip from './TaskTypeChip.vue'
import TaskTypePicker from './TaskTypePicker.vue'

const props = defineProps<{ workspaceId: string; task: TeamTask; change: (change: TaskChange) => Promise<TaskChangeOutcome> }>()

const none = 'none'

const team = useAtomValue(() => teamAtom(props.workspaceId)(props.task.team.id))

const repositories = useAtomValue(() => repositoriesAtom(props.workspaceId))

const projects = useAtomValue(() => missionsAtom(props.workspaceId))

const projectList = computed(() => readValue(readView(projects.value))?.items ?? [])

const detail = computed(() => readValue(readView(team.value)))

const people = computed(() => [...(detail.value?.members ?? []), ...(detail.value?.nonMembers ?? [])])

const latestRun = useLatestTaskRuns(
  () => props.workspaceId,
  () => [props.task]
)

const states = computed(() => detail.value?.states ?? [props.task.state])

const stateItems = computed(() => states.value.map(stateItem))

const priorityItems = priorities.map(item => ({ label: item.label, value: item.value, icon: item.icon }))

const agent = computed(() => latestRun(props.task.id)?.agent)

const assigneeName = computed(() =>
  props.task.assigneeId === undefined
    ? undefined
    : (people.value.find(person => person.id === props.task.assigneeId)?.name ?? 'Someone')
)

const assignee = computed(() => assigneeShown(assigneeName.value, agent.value))

const labelNames = computed(() => props.task.labels.map(label => label.name).join(', '))

const plan = computed(() =>
  planProperties(props.task, projectList.value, readValue(readView(repositories.value))?.items ?? [])
)

const setProject = (value: string) => {
  if (value === (props.task.projectId ?? none)) return

  return props.change(value === none ? { kind: 'plan' } : { kind: 'plan', projectId: value })
}

const setMilestone = (value: string) => {
  if (props.task.projectId === undefined || value === (props.task.milestoneId ?? none)) return

  return props.change({
    kind: 'plan',
    projectId: props.task.projectId,
    ...(value === none ? undefined : { milestoneId: value })
  })
}

const setState = (stateId: string) => {
  const state = states.value.find(candidate => candidate.id === stateId)

  if (state !== undefined && state.id !== props.task.state.id) return props.change({ kind: 'state', state })
}

const setPriority = (priority: TeamTask['priority']) => {
  if (priority !== props.task.priority) return props.change({ kind: 'priority', priority })
}

const setAssignee = (assigneeId: string | undefined) => {
  if (assigneeId === props.task.assigneeId) return

  return props.change(assigneeId === undefined ? { kind: 'assignee' } : { kind: 'assignee', assigneeId })
}

const setRepository = (value: string) => {
  if (value === (props.task.repoBindingId ?? none)) return

  return props.change(value === none ? { kind: 'repository' } : { kind: 'repository', repoBindingId: value })
}

const personName = (id: string) => people.value.find(person => person.id === id)?.name

const creator = computed(() =>
  props.task.creator.type === 'human' ? (personName(props.task.creator.id) ?? 'Someone') : 'An agent'
)

const stateOpen = ref(false)

const priorityOpen = ref(false)

const assigneeOpen = ref(false)

const typeOpen = ref(false)

const labelsOpen = ref(false)

const projectOpen = ref(false)

const taskCommand = useTaskCommand()

const commandMenus = {
  state: stateOpen,
  priority: priorityOpen,
  assignee: assigneeOpen,
  loop: assigneeOpen,
  labels: labelsOpen,
  project: projectOpen
} as const

watch(
  taskCommand,
  command => {
    if (command?.taskId !== props.task.id) return

    commandMenus[command.action].value = true
    taskCommand.value = undefined
  },
  { immediate: true }
)

const menus = new Map([
  ['s', stateOpen],
  ['p', priorityOpen],
  ['a', assigneeOpen],
  ['t', typeOpen]
])

/** S, P, A and T open the Task's menus, unless a list row has focus: they are then that row's. */
const onKey = (event: KeyboardEvent) => {
  const menu = menus.get(event.key.toLowerCase())

  if (menu === undefined || keyIsTaken(event) || document.activeElement?.closest('[data-task-row]')) return

  event.preventDefault()
  menu.value = true
}

onMounted(() => window.addEventListener('keydown', onKey))

onBeforeUnmount(() => window.removeEventListener('keydown', onKey))

const origins: Record<TeamTask['origin']['kind'], string> = {
  manual: 'Made by hand',
  launch: 'A launched Run',
  plan_ticket: 'A plan ticket',
  event: 'An event',
  alert: 'A monitoring alert',
  follow_up: 'A Run’s follow-up',
  migrated: 'Migrated'
}
</script>

<template>
  <aside class="kitman-task-properties" aria-label="Properties">
    <dl class="space-y-3">
      <div>
        <dt>Type</dt>
        <dd>
          <CommonShortcutTip :text="`Change Type: ${task.type.name}`" :keys="['t']">
            <TaskTypePicker
              v-model:open="typeOpen"
              :workspace-id="workspaceId"
              :type-id="task.type.id"
              :aria-label="`Type: ${task.type.name}`"
              class="w-full"
              @change="type => change({ kind: 'type', type })"
            >
              <TaskTypeChip :type="task.type" />
            </TaskTypePicker>
          </CommonShortcutTip>
        </dd>
      </div>
      <div>
        <dt>State</dt>
        <dd>
          <UTooltip :text="task.state.name">
            <USelect
              v-model:open="stateOpen"
              :model-value="task.state.id"
              :items="stateItems"
              class="w-full"
              aria-label="State"
              @update:model-value="setState(String($event))"
            />
          </UTooltip>
        </dd>
      </div>
      <div>
        <dt>Priority</dt>
        <dd>
          <USelect
            v-model:open="priorityOpen"
            :model-value="task.priority"
            :items="priorityItems"
            class="w-full"
            aria-label="Priority"
            @update:model-value="setPriority($event as TeamTask['priority'])"
          />
        </dd>
      </div>
      <div>
        <dt>Assignee</dt>
        <dd>
          <CommonShortcutTip :text="`Change assignee: ${assignee.label}`" :keys="['a']">
            <TaskAssigneeMenu
              v-model:open="assigneeOpen"
              :workspace-id="workspaceId"
              :task="task"
              :people="people"
              :agent="agent"
              class="w-full"
              :aria-label="`Assignee: ${assignee.kind === 'nobody' ? 'nobody' : assignee.label}`"
              @assign="setAssignee"
            >
              <span class="flex min-w-0 items-center gap-2">
                <UAvatar v-if="assignee.kind === 'person'" :alt="assignee.label" size="2xs" />
                <span v-else-if="assignee.kind === 'agent'" class="kitman-agent-avatar" aria-hidden="true">
                  <UIcon name="i-lucide-bot" class="size-3" />
                </span>
                <UIcon v-else name="i-lucide-circle-user-round" class="size-4 text-muted" />
                <span class="truncate">{{ assignee.label }}</span>
              </span>
            </TaskAssigneeMenu>
          </CommonShortcutTip>
          <TaskAgentChip v-if="agent" :task-key="task.key" :agent="agent" class="mt-2" />
        </dd>
      </div>
      <div>
        <dt>Labels</dt>
        <dd>
          <UTooltip :text="labelNames" :disabled="task.labels.length === 0">
            <TaskLabelPicker
              v-model:open="labelsOpen"
              :workspace-id="workspaceId"
              :labels="task.labels"
              aria-label="Labels"
              class="w-full"
              @change="labels => change({ kind: 'labels', labels })"
            >
              <TaskLabelChips v-if="task.labels.length > 0" :labels="task.labels" />
              <span v-else class="text-sm text-muted">No labels</span>
            </TaskLabelPicker>
          </UTooltip>
        </dd>
      </div>
      <div>
        <dt>{{ plan.project.label }}</dt>
        <dd>
          <UTooltip :text="plan.project.shown">
            <USelect
              v-model:open="projectOpen"
              :model-value="plan.project.value"
              :items="plan.project.items"
              class="w-full"
              :aria-label="`${plan.project.label}: ${plan.project.shown}`"
              @update:model-value="setProject(String($event))"
            />
          </UTooltip>
        </dd>
      </div>
      <div>
        <dt>{{ plan.milestone.label }}</dt>
        <dd>
          <UTooltip :text="plan.milestone.shown" :disabled="plan.milestone.disabled">
            <USelect
              :model-value="plan.milestone.value"
              :items="plan.milestone.items"
              :disabled="plan.milestone.disabled"
              class="w-full"
              :aria-label="`${plan.milestone.label}: ${plan.milestone.shown}`"
              @update:model-value="setMilestone(String($event))"
            />
          </UTooltip>
        </dd>
      </div>
      <div>
        <dt>{{ plan.repository.label }}</dt>
        <dd>
          <UTooltip :text="plan.repository.shown">
            <USelect
              :model-value="plan.repository.value"
              :items="plan.repository.items"
              class="w-full"
              :aria-label="`${plan.repository.label}: ${plan.repository.shown}`"
              @update:model-value="setRepository(String($event))"
            />
          </UTooltip>
        </dd>
      </div>
      <div>
        <dt>Target branch</dt>
        <dd>
          <SettingsTargetBranchField :scope="{ kind: 'task', taskId: task.id }" label="Target branch" />
        </dd>
      </div>
      <div>
        <dt>Team</dt>
        <dd>
          <UTooltip :text="task.team.name">
            <NuxtLink :to="`/work/teams/${encodeURIComponent(task.team.key)}`" class="block truncate text-sm hover:underline">
              {{ task.team.name }}
            </NuxtLink>
          </UTooltip>
        </dd>
      </div>
      <div>
        <dt>Origin</dt>
        <dd class="text-sm">{{ origins[task.origin.kind] }}</dd>
      </div>
      <div>
        <dt>Creator</dt>
        <dd class="text-sm">{{ creator }}</dd>
      </div>
    </dl>
  </aside>
</template>
