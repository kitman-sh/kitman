<script setup lang="ts">
import { missionCopy, missionsPath } from '~~/shared/types/mission-copy'
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { Project, ProjectEdit } from '@kitman-sh/sdk/effect'
import { readValue, readView, revalidatedValue } from '~/utils/kitman-atoms'
import {
  addMilestoneAtom,
  addMissionMemberAtom,
  deleteMissionAtom,
  deleteMilestoneAtom,
  healthChip,
  meter,
  missionAtom,
  missionProgressAtom,
  missionStatuses,
  missionTasksAtom,
  moveMilestone,
  removeMissionMemberAtom,
  reorderMilestonesAtom,
  tasksByMilestone,
  updateMissionAtom,
  updateMilestoneAtom
} from '~/utils/missions'
import TaskDeliveryChips from '../tasks/TaskDeliveryChips.vue'
import { priorityLabel } from '~/utils/task-view'
import TaskPriorityIcon from '../tasks/TaskPriorityIcon.vue'
import TaskStateIcon from '../tasks/TaskStateIcon.vue'
import MissionVisions from './MissionVisions.vue'
import PmToggle from '../pm/PmToggle.vue'
import PmPanel from '../pm/PmPanel.vue'
import TalkToPm from '../pm/TalkToPm.vue'
import MissionAutoPostToggle from './MissionAutoPostToggle.vue'
import MissionDeliveryGrant from './MissionDeliveryGrant.vue'
import MissionLatestUpdate from './MissionLatestUpdate.vue'
import MissionProgressBar from './MissionProgressBar.vue'
import MissionReleases from './MissionReleases.vue'
import MissionProposalSource from './MissionProposalSource.vue'

type Milestone = Project['milestones'][number]

const props = defineProps<{ workspaceId: string; projectId: string }>()

const none = 'none'

const allTeams = 'all'

const registry = injectRegistry()

// A Release the viewer previews leads the Project's update for its filled button.
provideMainActionGroup()

const project = useAtomValue(() => missionAtom(props.workspaceId)(props.projectId))

const view = useReadViewForgettingRefused(() => project.value)

const progress = useAtomValue(() => missionProgressAtom(props.workspaceId)(props.projectId))

const progressView = computed(() => readView(progress.value))

const tasks = useAtomValue(() => missionTasksAtom(props.workspaceId)(props.projectId))

const tasksView = computed(() => readView(tasks.value))

const gateTask = computed(() => {
  const gateTaskId = 'value' in view.value ? view.value.value.gateTaskId : undefined
  const listed = tasksView.value

  return gateTaskId === undefined || !('value' in listed)
    ? undefined
    : listed.value.items.find(task => task.id === gateTaskId)
})

const gateUnshown = computed(() =>
  tasksView.value.state === 'loading'
    ? 'Loading…'
    : tasksView.value.state === 'ready'
      ? 'not visible to you'
      : 'could not be read'
)

const reload = () => {
  registry.refresh(missionAtom(props.workspaceId)(props.projectId))
  registry.refresh(missionProgressAtom(props.workspaceId)(props.projectId))
  registry.refresh(missionTasksAtom(props.workspaceId)(props.projectId))
}

const people = useWorkspacePeople(() => props.workspaceId)

const leadItems = computed(() => [
  { label: 'No lead', value: none },
  ...people.value.map(person => ({ label: person.name, value: person.id }))
])

const statusItems = missionStatuses.map(item => ({ label: item.label, value: item.value, icon: item.icon }))

const update = useAtomAction(updateMissionAtom)

const addMilestone = useAtomAction(addMilestoneAtom)

const updateMilestone = useAtomAction(updateMilestoneAtom)

const reorder = useAtomAction(reorderMilestonesAtom)

const removeMilestone = useAtomAction(deleteMilestoneAtom)

const removeProject = useAtomAction(deleteMissionAtom)

const invite = useAtomAction(addMissionMemberAtom)

const uninvite = useAtomAction(removeMissionMemberAtom)

const failure = computed(
  () =>
    update.failure.value ||
    invite.failure.value ||
    uninvite.failure.value ||
    addMilestone.failure.value ||
    updateMilestone.failure.value ||
    reorder.failure.value ||
    removeMilestone.failure.value
)

const target = () => ({ workspaceId: props.workspaceId, projectId: props.projectId })

const save = (change: ProjectEdit) => update.run({ ...target(), project: change })

const typed = (event: Event) =>
  event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement ? event.target.value : ''

const rename = (current: Project, event: Event) => {
  const name = typed(event).trim()

  if (name !== '' && name !== current.name) return save({ name })
}

const editingDescription = ref(false)

const descriptionDraft = ref('')

/** The saved description the editor stays open for, until the Project read back shows it. */
const closeWhenShown = ref<string>()

watch(
  () => readValue(view.value)?.description,
  shown => {
    if (!editingDescription.value && closeWhenShown.value === undefined) descriptionDraft.value = shown ?? ''
  },
  { immediate: true }
)

watchEffect(() => {
  if (closeWhenShown.value === undefined || closeWhenShown.value !== (readValue(view.value)?.description ?? '')) return
  closeWhenShown.value = undefined
  editingDescription.value = false
})

const editDescription = (current: Project) => {
  descriptionDraft.value = current.description ?? ''
  editingDescription.value = true
}

async function describe(current: Project) {
  const description = descriptionDraft.value.trim()

  if (description === (current.description ?? '')) editingDescription.value = false
  else if (await save({ description })) closeWhenShown.value = description
}

const setStatus = (current: Project, status: Project['status']) => {
  if (status !== current.status) return save({ status })
}

const setLead = (current: Project, lead: string) => {
  if (lead !== (current.leadId ?? none)) return save({ leadId: lead === none ? null : lead })
}

const setTargetDate = (current: Project, event: Event) => {
  const value = typed(event)

  if (value !== (current.targetDate ?? '')) return save({ targetDate: value === '' ? null : value })
}

const setPrivate = (closed: boolean) => save({ visibility: closed ? 'private' : 'workspace' })

const members = computed(() => {
  const memberIds = readValue(view.value)?.memberIds ?? []

  return {
    in: people.value.filter(person => memberIds.includes(person.id)),
    invitable: people.value
      .filter(person => !memberIds.includes(person.id))
      .map(person => ({ label: person.name, value: person.id }))
  }
})

const newMilestone = ref('')

const addBlocked = computed(() => (newMilestone.value.trim() === '' ? 'Name the milestone first' : undefined))

const add = () => {
  const name = newMilestone.value.trim()

  if (name === '') return

  return addMilestone.run({ ...target(), milestone: { name } }).then(added => {
    if (added) newMilestone.value = ''
  })
}

const editing = ref<{ id: string; name: string; targetDate: string }>()

const confirming = ref<string>()

const milestoneControlId = (milestoneId: string, control: 'name' | 'actions') =>
  `milestone-${milestoneId}-${control}`

const focusMilestoneControl = (milestoneId: string, control: 'name' | 'actions') =>
  nextTick(() => document.getElementById(milestoneControlId(milestoneId, control))?.focus())

const editMilestone = (milestone: Milestone) => {
  confirming.value = undefined
  editing.value = { id: milestone.id, name: milestone.name, targetDate: milestone.targetDate ?? '' }
}

const stopEditing = (milestone: Milestone) => {
  if (editing.value?.id !== milestone.id) return

  editing.value = undefined

  return focusMilestoneControl(milestone.id, 'name')
}

const saveMilestone = (milestone: Milestone) => {
  const draft = editing.value

  if (draft === undefined) return

  const name = draft.name.trim()

  const change = {
    ...(name !== '' && name !== milestone.name ? { name } : undefined),
    ...(draft.targetDate !== (milestone.targetDate ?? '')
      ? { targetDate: draft.targetDate === '' ? null : draft.targetDate }
      : undefined)
  }

  if (Object.keys(change).length === 0) return stopEditing(milestone)

  return updateMilestone.run({ ...target(), milestoneId: milestone.id, milestone: change }).then(saved => {
    if (saved) return stopEditing(milestone)
  })
}

const milestoneTasksId = (milestoneId: string) => `milestone-tasks-${milestoneId}`

const milestoneTasksShown = computed(() => (readValue(tasksView.value)?.items.length ?? 0) > 0)

const showMilestoneTasks = (milestone: Milestone) =>
  document.getElementById(milestoneTasksId(milestone.id))?.scrollIntoView({ block: 'start' })

const confirmDelete = (milestone: Milestone) => {
  editing.value = undefined
  confirming.value = milestone.id
}

const keepMilestone = (milestone: Milestone) => {
  confirming.value = undefined

  return focusMilestoneControl(milestone.id, 'actions')
}

const milestoneMenu = (milestones: readonly Milestone[], milestone: Milestone, index: number) => [
  [{ label: 'Edit', icon: 'i-lucide-pencil', onSelect: () => editMilestone(milestone) }],
  [
    {
      label: 'Move up',
      icon: 'i-lucide-arrow-up',
      disabled: index === 0,
      onSelect: () => move(milestones, milestone, -1)
    },
    {
      label: 'Move down',
      icon: 'i-lucide-arrow-down',
      disabled: index === milestones.length - 1,
      onSelect: () => move(milestones, milestone, 1)
    }
  ],
  [{ label: 'Delete', icon: 'i-lucide-trash-2', color: 'error' as const, onSelect: () => confirmDelete(milestone) }]
]

const move = (milestones: readonly Milestone[], milestone: Milestone, by: -1 | 1) =>
  reorder.run({ ...target(), milestoneIds: moveMilestone(milestones, milestone.id, by) })

const deleteMilestone = (milestones: readonly Milestone[], milestone: Milestone) => {
  const index = milestones.findIndex(item => item.id === milestone.id)
  const neighbour = milestones[index + 1] ?? milestones[index - 1]

  return removeMilestone.run({ ...target(), milestoneId: milestone.id }).then(deleted => {
    confirming.value = undefined

    if (!deleted) return focusMilestoneControl(milestone.id, 'actions')

    return nextTick(() =>
      document.getElementById(neighbour === undefined ? 'new-milestone' : milestoneControlId(neighbour.id, 'name'))?.focus()
    )
  })
}

const confirmingDelete = ref(false)

const projectMenu = [
  [{ label: `Delete ${missionCopy.nounLower}`, icon: 'i-lucide-trash-2', color: 'error' as const, onSelect: () => (confirmingDelete.value = true) }]
]

const keepProject = () => {
  confirmingDelete.value = false

  return nextTick(() => document.getElementById('project-actions')?.focus())
}

const destroy = () =>
  removeProject.run(target()).then(deleted => {
    confirmingDelete.value = false

    if (deleted) void navigateTo(missionsPath)
    else return nextTick(() => document.getElementById('project-actions')?.focus())
  })

const health = computed(() => healthChip(readValue(view.value)?.health))

const milestoneProgress = (milestoneId: string) => {
  const milestones = readValue(progressView.value)?.milestones

  if (milestones === undefined) return undefined

  return milestones.find(item => item.milestoneId === milestoneId) ?? { completed: 0, total: 0 }
}

const milestoneMeter = (milestoneId: string) => {
  const progress = milestoneProgress(milestoneId)

  return progress === undefined ? undefined : meter(progress)
}

const milestoneFacts = (milestone: Milestone) => {
  const progress = milestoneProgress(milestone.id)

  const counts =
    progress === undefined
      ? []
      : [`${progress.total} ${progress.total === 1 ? 'Task' : 'Tasks'}`, `${meter(progress).label} done`]

  return [milestone.targetDate, ...counts].filter(Boolean).join(' · ')
}

const teamFilter = ref(allTeams)

const taskTeams = computed(
  () => new Map((readValue(tasksView.value)?.items ?? []).map(task => [task.team.id, task.team.name]))
)

const spansTeams = computed(() => taskTeams.value.size > 1)

const teamItems = computed(() => [
  { label: 'All Teams', value: allTeams },
  ...[...taskTeams.value].map(([value, label]) => ({ label, value })).toSorted((a, b) => a.label.localeCompare(b.label))
])

const assigneeName = (assigneeId: string | undefined) =>
  assigneeId === undefined ? undefined : (people.value.find(person => person.id === assigneeId)?.name ?? 'Someone')

const groups = computed(() =>
  tasksByMilestone(
    readValue(tasksView.value)?.items ?? [],
    readValue(view.value)?.milestones ?? [],
    teamFilter.value === allTeams ? undefined : teamFilter.value
  )
)
</script>

<template>
  <div v-if="view.state === 'loading'" class="space-y-4" aria-busy="true" :aria-label="`Loading the ${missionCopy.noun}`">
    <USkeleton class="h-5 w-24" />
    <USkeleton class="h-9 w-2/3" />
    <USkeleton class="h-40" />
  </div>
  <UEmpty
    v-else-if="view.state === 'failed'"
    icon="i-lucide-circle-alert"
    :title="`The ${missionCopy.noun} could not be read`"
    :description="view.message"
    :actions="[
      { label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload },
      { label: missionCopy.plural, color: 'neutral', variant: 'ghost', to: missionsPath }
    ]"
  />
  <article v-else class="kitman-project-page space-y-8">
    <UAlert
      v-if="view.state === 'stale'"
      color="warning"
      variant="soft"
      icon="i-lucide-cloud-off"
      :title="`Showing the ${missionCopy.noun} as last read`"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />
    <UAlert v-if="failure" color="error" variant="soft" icon="i-lucide-circle-alert" title="Not saved" :description="failure" role="alert" />

    <header class="space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <CommonBreadcrumbs :items="[{ label: missionCopy.plural, to: missionsPath }, { label: view.value.name }]" />
        <CommonConfirmPrompt
          v-if="confirmingDelete"
          confirm-label="Delete, taking its Tasks out of it"
          :loading="removeProject.pending.value"
          @confirm="destroy"
          @keep="keepProject"
        />
        <UDropdownMenu v-else :items="projectMenu">
          <UButton id="project-actions" icon="i-lucide-ellipsis" size="sm" color="neutral" variant="ghost" :aria-label="`${missionCopy.noun} actions`" />
        </UDropdownMenu>
      </div>
      <UAlert
        v-if="removeProject.failure.value"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        title="Not deleted"
        :description="removeProject.failure.value"
        role="alert"
      />
      <label for="project-name" class="sr-only">Name</label>
      <UInput
        id="project-name"
        :model-value="view.value.name"
        variant="ghost"
        size="xl"
        maxlength="120"
        class="w-full"
        :ui="{ base: 'text-2xl font-display font-extrabold px-0' }"
        @change="rename(view.value, $event)"
        @keydown.enter="($event.target as HTMLInputElement).blur()"
      />
      <p v-if="view.value.promise" class="text-muted" data-testid="mission-promise">{{ view.value.promise }}</p>
      <MissionProposalSource
        v-if="view.value.proposal"
        :workspace-id="workspaceId"
        :proposal-id="view.value.proposal.id"
        :revision="view.value.proposal.revision"
      />
      <p v-if="view.value.gateTaskId" class="text-sm" data-testid="mission-gate">
        Gate Task:
        <NuxtLink v-if="gateTask" :to="`/work/tasks/${encodeURIComponent(gateTask.key)}`" class="underline">
          {{ gateTask.key }} {{ gateTask.title }}
        </NuxtLink>
        <span v-else>{{ gateUnshown }}</span>
      </p>
      <div class="kitman-plan-meta">
        <UFormField label="Status" size="sm">
          <USelect
            :model-value="view.value.status"
            :items="statusItems"
            size="sm"
            class="w-36"
            @update:model-value="setStatus(view.value, $event)"
          />
        </UFormField>
        <div class="kitman-plan-fact">
          <span id="project-health" class="kitman-plan-fact-label">Health</span>
          <UBadge :color="health.color" variant="soft" :label="health.label" aria-labelledby="project-health" />
        </div>
        <UFormField label="Lead" size="sm">
          <USelect
            :model-value="view.value.leadId ?? none"
            :items="leadItems"
            size="sm"
            class="w-44"
            @update:model-value="setLead(view.value, String($event))"
          />
        </UFormField>
        <UFormField label="Target date" size="sm">
          <UInput
            :model-value="view.value.targetDate ?? ''"
            type="date"
            size="sm"
            @change="setTargetDate(view.value, $event)"
          />
        </UFormField>
        <UFormField label="Visibility" size="sm">
          <USwitch
            :model-value="view.value.visibility === 'private'"
            label="Private"
            size="sm"
            class="h-8"
            @update:model-value="setPrivate($event)"
          />
        </UFormField>
        <div v-if="view.value.teams.length > 0" class="kitman-plan-fact">
          <span id="project-teams" class="kitman-plan-fact-label">Teams</span>
          <ul class="kitman-plan-teams" aria-labelledby="project-teams">
            <li v-for="team in view.value.teams" :key="team.id">
              <UBadge color="neutral" variant="outline" :label="team.key" :title="team.name" />
            </li>
          </ul>
        </div>
      </div>
      <PmToggle v-if="!view.value.visionId" :workspace-id="workspaceId" kind="mission" :id="projectId" />
      <TalkToPm :id="projectId" :workspace-id="workspaceId" kind="mission" />
      <PmPanel :id="projectId" :workspace-id="workspaceId" kind="mission" />
      <MissionAutoPostToggle :workspace-id="workspaceId" :project-id="projectId" :lead-id="view.value.leadId" />
      <div v-if="view.value.visibility === 'private'" class="kitman-plan-meta">
        <ul class="kitman-plan-teams" :aria-label="`Members, who alone see the ${missionCopy.noun}`">
          <li v-for="person in members.in" :key="person.id">
            <UBadge color="neutral" variant="soft" :label="person.name">
              <template #trailing>
                <UButton
                  size="xs"
                  color="neutral"
                  variant="link"
                  icon="i-lucide-x"
                  :aria-label="`Remove ${person.name}`"
                  :disabled="members.in.length === 1"
                  :title="members.in.length === 1 ? `A ${missionCopy.noun} keeps at least one member` : undefined"
                  @click="uninvite.run({ ...target(), userId: person.id })"
                />
              </template>
            </UBadge>
          </li>
        </ul>
        <USelect
          v-if="members.invitable.length > 0"
          :items="members.invitable"
          placeholder="Invite"
          size="sm"
          :aria-label="`Invite to the ${missionCopy.noun}`"
          class="w-44"
          @update:model-value="invite.run({ ...target(), userId: String($event) })"
        />
      </div>
      <template v-if="editingDescription || !view.value.description">
        <label for="project-description" class="sr-only">Description</label>
        <UTextarea
          id="project-description"
          v-model="descriptionDraft"
          :rows="editingDescription ? 6 : 1"
          autoresize
          variant="ghost"
          class="w-full"
          :ui="{ base: 'px-0 text-muted' }"
          :placeholder="`What this ${missionCopy.noun} delivers`"
          :autofocus="editingDescription"
          @blur="describe(view.value)"
        />
      </template>
      <div v-else class="flex items-start gap-2">
        <MarkdownText :text="view.value.description" class="flex-1 text-muted" />
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-pencil"
          aria-label="Edit the description"
          @click="editDescription(view.value)"
        />
      </div>
      <MissionVisions
        :workspace-id="workspaceId"
        :project-id="projectId"
        :vision-id="view.value.visionId"
        :removed-vision-links="revalidatedValue(view)?.removedVisionLinks ?? []"
      />
      <div class="kitman-plan-overall">
        <MissionProgressBar :progress="view.value.progress" label="Overall progress" with-counts />
      </div>
      <p v-if="view.value.progress.total === 0" class="text-sm text-muted">
        No Tasks yet. Choose this {{ missionCopy.noun }} in a Task's properties to count it here.
      </p>
    </header>

    <CommonMainActionRank :position="1">
      <MissionLatestUpdate :workspace-id="workspaceId" :project-id="projectId" :project-name="view.value.name" />
    </CommonMainActionRank>

    <section class="space-y-2" aria-labelledby="project-release">
      <h2 id="project-release" class="kitman-section-title">Release</h2>
      <p class="text-sm text-muted">
        Name the {{ missionCopy.noun }} by its version, such as 0.11.0: per Milestone, each Milestone before the last cuts the next
        release candidate and the last cuts the version; per {{ missionCopy.noun }}, the version is cut once its Tasks are done.
        On each merge, whether set here or inherited, Release ships each merge under the next version tag and never
        cuts this {{ missionCopy.noun }}’s version: choose a Milestone or the {{ missionCopy.noun }} to cut it. When a person, a Schedule or a Loop
        starts it, no merge, Milestone or {{ missionCopy.noun }} releases by itself.
      </p>
      <SettingsReleaseTriggerSelect
        layer="mission"
        :workspace-id="workspaceId"
        :project-id="projectId"
        label="When Release runs"
        :can-change="true"
      />
      <SettingsTargetBranchField :scope="{ kind: 'project', workspaceId, projectId }" label="Target branch" />
      <h3 class="kitman-section-title">Where its work is</h3>
      <p class="text-sm text-muted">
        Per repository, as the forge's Events last told Kitman: the branch its Releases tag, what waits on it, and what
        it released. Release now releases what has merged so far, as the {{ missionCopy.noun }}'s or a Milestone's close would, with
        that When Clause's Input Defaults; after a Release that published its tag and failed, it deploys that tag again.
      </p>
      <CommonMainActionRank :position="0">
        <MissionReleases :workspace-id="workspaceId" :project-id="projectId" :project="view.value" />
      </CommonMainActionRank>
    </section>

    <section class="space-y-2" aria-labelledby="project-input-defaults">
      <h2 id="project-input-defaults" class="kitman-section-title">Input Defaults</h2>
      <p class="text-sm text-muted">
        Values a Loop's Runs for this {{ missionCopy.noun }}'s Tasks take, for every Run or only those one When Clause starts, such as
        a prerelease for Release when a Milestone is done. A Run's own Input wins; a field left empty here inherits its
        Team's, then the Workspace's, then the Kit's.
      </p>
      <LoopsInputDefaultsSection :workspace-id="workspaceId" :mission-id="projectId" :can-change="true" />
    </section>

    <section class="space-y-2" aria-labelledby="project-delivery">
      <h2 id="project-delivery" class="kitman-section-title">Delivery</h2>
      <p class="text-sm text-muted">
        On an epic branch, each sub-task lands on its epic's branch, and the epic's ChangeRequest goes to the default
        branch, and on to Release, once every sub-task is done.
      </p>
      <SettingsDeliveryTargetSelect
        layer="mission"
        :workspace-id="workspaceId"
        :project-id="projectId"
        label="Where delivery lands"
        :can-change="true"
      />
      <MissionDeliveryGrant
        :key="projectId"
        :workspace-id="workspaceId"
        :project-id="projectId"
        :lead-id="view.value.leadId"
        :status="view.value.status"
        :repositories="view.value.repositories"
      />
    </section>

    <section class="space-y-3" aria-labelledby="project-milestones">
      <h2 id="project-milestones" class="kitman-section-title">Milestones</h2>
      <p v-if="view.value.milestones.length === 0" class="text-sm text-muted">No Milestones yet. Add the stages toward the deliverable.</p>
      <ol v-else class="kitman-milestone-timeline" aria-label="Milestones">
        <li v-for="(milestone, index) in view.value.milestones" :key="milestone.id" class="group">
          <span class="kitman-milestone-dot" aria-hidden="true" />
          <form
            v-if="editing?.id === milestone.id"
            class="flex flex-1 flex-wrap items-center gap-2"
            @submit.prevent="saveMilestone(milestone)"
            @keydown.esc="stopEditing(milestone)"
          >
            <UInput
              v-model="editing.name"
              maxlength="120"
              size="sm"
              class="min-w-40 flex-1"
              autofocus
              :aria-label="`Name of ${milestone.name}`"
            />
            <UInput v-model="editing.targetDate" type="date" size="sm" :aria-label="`Target date of ${milestone.name}`" />
            <UButton type="submit" size="xs" label="Save" variant="soft" :loading="updateMilestone.pending.value" />
            <UButton size="xs" color="neutral" variant="ghost" label="Cancel" @click="stopEditing(milestone)" />
          </form>
          <SettingsTargetBranchField
            v-if="editing?.id === milestone.id"
            class="basis-full"
            :scope="{ kind: 'milestone', workspaceId, projectId, milestoneId: milestone.id }"
            :label="`Target branch of ${milestone.name}`"
          />
          <template v-else>
            <button
              v-if="milestoneTasksShown"
              :id="milestoneControlId(milestone.id, 'name')"
              type="button"
              class="min-w-40 flex-1 truncate text-start font-medium hover:underline"
              :title="`Show the Tasks in ${milestone.name}`"
              @click="showMilestoneTasks(milestone)"
            >
              {{ milestone.name }}
            </button>
            <span v-else :id="milestoneControlId(milestone.id, 'name')" tabindex="-1" class="min-w-40 flex-1 truncate font-medium">
              {{ milestone.name }}
            </span> <span class="text-xs text-muted tabular-nums">{{ milestoneFacts(milestone) }}</span>
            <UProgress
              v-if="milestoneMeter(milestone.id) !== undefined"
              :model-value="milestoneMeter(milestone.id)?.value"
              size="sm"
              class="kitman-plan-milestone-meter"
              :aria-label="`${milestone.name}: ${milestoneMeter(milestone.id)?.label} done`"
            />
            <CommonConfirmPrompt
              v-if="confirming === milestone.id"
              :confirm-label="`Delete ${milestone.name}, keeping its Tasks in the ${missionCopy.noun}`"
              :loading="removeMilestone.pending.value"
              @confirm="deleteMilestone(view.value.milestones, milestone)"
              @keep="keepMilestone(milestone)"
            />
            <UDropdownMenu v-else :items="milestoneMenu(view.value.milestones, milestone, index)">
              <UButton
                :id="milestoneControlId(milestone.id, 'actions')"
                icon="i-lucide-ellipsis"
                size="xs"
                color="neutral"
                variant="ghost"
                class="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100"
                :aria-label="`Actions for ${milestone.name}`"
              />
            </UDropdownMenu>
          </template>
        </li>
      </ol>
      <form class="flex gap-2" @submit.prevent="add">
        <UInput id="new-milestone" v-model="newMilestone" maxlength="120" class="min-w-0 flex-1" placeholder="New milestone" aria-label="New milestone" />
        <UButton type="submit" icon="i-lucide-plus" label="Add" color="neutral" variant="outline" :loading="addMilestone.pending.value" :disabled="addBlocked !== undefined" :title="addBlocked" />
      </form>
    </section>

    <section class="space-y-3" aria-labelledby="project-tasks">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 id="project-tasks" class="kitman-section-title">
          Tasks <span v-if="tasksView.state !== 'loading' && tasksView.state !== 'failed'" class="text-muted">{{ tasksView.value.items.length }}</span>
        </h2>
        <USelect v-model="teamFilter" :items="teamItems" class="w-44" aria-label="Filter by Team" />
      </div>
      <div v-if="tasksView.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Tasks">
        <USkeleton v-for="index in 3" :key="index" class="h-9" />
      </div>
      <UAlert
        v-else-if="tasksView.state === 'failed'"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        title="Tasks could not be read"
        :description="tasksView.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      />
      <p v-else-if="tasksView.value.items.length === 0" class="text-sm text-muted">
        No Tasks in this {{ missionCopy.noun }} yet. Open a Task and choose this {{ missionCopy.noun }} in its properties.
      </p>
      <div v-else class="space-y-4">
        <section
          v-for="group in groups"
          :id="group.milestone === undefined ? undefined : milestoneTasksId(group.milestone.id)"
          :key="group.milestone?.id ?? 'none'"
          class="scroll-mt-4"
          :aria-label="group.milestone?.name ?? 'No milestone'"
        >
          <h3 class="kitman-project-group">
            {{ group.milestone?.name ?? 'No milestone' }} <span class="text-muted">{{ group.tasks.length }}</span>
          </h3>
          <p v-if="group.tasks.length === 0" class="px-2 py-1 text-sm text-muted">No Tasks.</p>
          <ul v-else class="kitman-project-tasks">
            <li v-for="task in group.tasks" :key="task.id">
              <NuxtLink :to="`/work/tasks/${encodeURIComponent(task.key)}`">
                <TaskPriorityIcon
                  :priority="task.priority"
                  :title="priorityLabel(task.priority)"
                  :class="{ 'kitman-task-row-placeholder': task.priority === 'none' }"
                />
                <TaskStateIcon :state="task.state" />
                <span class="font-mono text-xs text-muted">{{ task.key }}</span>
                <span class="min-w-0 flex-1 truncate">{{ task.title }}</span>
                <TaskDeliveryChips v-if="task.delivery" :delivery="task.delivery" />
                <span class="kitman-project-task-column text-xs text-muted max-sm:sr-only" :title="task.state.name">
                  {{ task.state.name }}
                </span>
                <span
                  v-if="spansTeams"
                  class="kitman-project-task-column text-xs text-muted max-sm:sr-only"
                  :title="task.team.name"
                >
                  {{ task.team.name }}
                </span>
                <span class="kitman-project-task-assignee">
                  <template v-if="assigneeName(task.assigneeId)">
                    <UAvatar :alt="assigneeName(task.assigneeId)" size="2xs" />
                    <span class="truncate max-sm:sr-only" :title="assigneeName(task.assigneeId)">
                      {{ assigneeName(task.assigneeId) }}
                    </span>
                  </template>
                  <span v-else class="text-muted max-sm:sr-only">Unassigned</span>
                </span>
              </NuxtLink>
            </li>
          </ul>
        </section>
      </div>
    </section>

    <MemorySubjectMemory :workspace-id="workspaceId" subject="mission" :subject-id="projectId" />
  </article>
</template>
