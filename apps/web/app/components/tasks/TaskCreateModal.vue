<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import { AsyncResult, Atom, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { SimilarItem, SimilarResult } from '@kitman/core'
import type { KitmanClientError, TeamTask } from '@kitman-sh/sdk/effect'
import { innerFamily } from '~/utils/inner-family'
import { buildCreateTaskSimilarText } from '~/utils/relation-suggestions'
import { isSafeInternalLink, RelatedWorkLexicalNotice } from '~/utils/similar'
import { recordSimilarClickAtom } from '~/utils/similar-atoms'
import { kitmanRuntime, readValue, readView, withApi } from '~/utils/kitman-atoms'
import { labelsAtom } from '~/utils/labels'
import { firstTeam } from '~/utils/new-run'
import { applyTemplate, editField, newTaskForm, newTaskSubmission, type NewTaskForm } from '~/utils/new-task-form'
import { missionsAtom } from '~/utils/missions'
import { assignTaskLoopAtom, createTaskAtom, createTaskForLoopAtom, repositoriesAtom, taskLoopsAtom } from '~/utils/task-atoms'
import { taskTemplatesAtom } from '~/utils/task-templates'
import { taskTypesAtom } from '~/utils/task-types'
import { priorities, stateItem } from '~/utils/task-view'
import { teamAtom, teamsAtom } from '~/utils/team-atoms'
import TaskLabelChips from './TaskLabelChips.vue'
import TaskLabelPicker from './TaskLabelPicker.vue'
import TaskTypeChip from './TaskTypeChip.vue'
import TaskTypePicker from './TaskTypePicker.vue'

/**
 * `fromTriage` makes the Task in the Team's Triage, as the Triage view does. Without `teamId` it opens on the person's
 * first Team. `withHandOff` opens it with "Hand to an agent" on.
 */
const props = defineProps<{ workspaceId: string; teamId?: string; fromTriage?: boolean; withHandOff?: boolean }>()

const open = defineModel<boolean>('open', { required: true })

const none = 'none'

const create = useAtomAction(createTaskAtom)

const createForLoop = useAtomAction(createTaskForLoopAtom)

const assignLoop = useAtomAction(assignTaskLoopAtom)

const blankForm = (teamId: string): NewTaskForm => ({ ...newTaskForm(teamId), handOff: props.withHandOff === true })

const form = ref<NewTaskForm>(blankForm(props.teamId ?? ''))

const errors = ref<{ readonly title?: string; readonly loop?: string }>({})

const moreOptions = ref(false)

const priority = ref<TeamTask['priority']>('none')

const assigneeId = ref(none)

const stateId = ref(none)

const createMore = ref(false)

/** A Task made whose Loop did not start: Retry assigns the Loop again. */
const refused = ref<{ readonly taskId: string; readonly key: string; readonly loop: string; readonly reason: string }>()

const field = <Field extends 'title' | 'body' | 'teamId' | 'handOff' | 'promise'>(name: Field) =>
  computed({
    get: () => form.value[name],
    set: value => {
      form.value = editField(form.value, name, value)
    }
  })

const chosenField = (name: 'projectId' | 'repoBindingId' | 'loop') =>
  computed({
    get: () => form.value[name] ?? none,
    set: (value: string) => {
      form.value = editField(form.value, name, value === none ? undefined : value)
    }
  })

const title = field('title')

const body = field('body')

const chosenTeamId = field('teamId')

const similarText = computed(() => buildCreateTaskSimilarText(title.value, body.value))

const debouncedSimilar = shallowRef<{ readonly teamId: string; readonly text: string }>()

let similarTimer: ReturnType<typeof setTimeout> | undefined

watch(
  [open, chosenTeamId, similarText],
  ([isOpen, teamId, text]) => {
    if (similarTimer !== undefined) {
      clearTimeout(similarTimer)
      similarTimer = undefined
    }

    if (!isOpen || teamId.length === 0 || text.length === 0) {
      debouncedSimilar.value = undefined

      return
    }

    similarTimer = setTimeout(() => {
      debouncedSimilar.value = { teamId, text }
    }, 250)
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  if (similarTimer !== undefined) clearTimeout(similarTimer)
})

const createSimilarAtom = Atom.family((workspaceId: string) =>
  innerFamily((key: string) => {
    const sep = key.indexOf('\0')
    const teamId = sep === -1 ? '' : key.slice(0, sep)
    const text = sep === -1 ? '' : key.slice(sep + 1)

    return kitmanRuntime.atom(
      withApi(api =>
        api.findSimilar(workspaceId, {
          scope: { teamId },
          to: { text },
          kinds: ['task'],
          limit: 5,
          callSite: 'create_dialog'
        })
      )
    )
  })
)

const emptySimilar = Atom.make(AsyncResult.initial<SimilarResult, KitmanClientError>(true))

const similarCandidates = useAtomValue(() => {
  const query = debouncedSimilar.value

  if (query === undefined) return emptySimilar

  return createSimilarAtom(props.workspaceId)(`${query.teamId}\0${query.text}`)
})

const similarView = computed(() => {
  if (debouncedSimilar.value === undefined) return undefined

  return readView(similarCandidates.value)
})

const similarItems = computed(() =>
  similarView.value?.state === 'ready'
    ? similarView.value.value.items.filter(item => item.kind === 'task' && isSafeInternalLink(item.link))
    : []
)

const recordClick = useAtomSet(() => recordSimilarClickAtom, { mode: 'promiseExit' })

const onOpenSimilarItem = (item: SimilarItem) => {
  if (similarView.value?.state !== 'ready') return

  const impressionId = similarView.value.value.impressionId

  if (impressionId === undefined) return

  void recordClick({
    workspaceId: props.workspaceId,
    click: {
      impressionId,
      ref: { kind: item.kind, id: item.id },
      rank: item.rank
    }
  })
}

const handOff = field('handOff')

const projectId = chosenField('projectId')

const repoBindingId = chosenField('repoBindingId')

const loop = chosenField('loop')

const linesField = (name: 'acceptanceCriteria' | 'outOfScope') =>
  computed({
    get: () => form.value[name].join('\n'),
    set: text => {
      form.value = editField(form.value, name, text.split('\n'))
    }
  })

const promise = field('promise')

const criteria = linesField('acceptanceCriteria')

const outOfScope = linesField('outOfScope')

watch(open, isOpen => {
  if (!isOpen && refused.value !== undefined) reset()

  if (isOpen && props.teamId !== undefined) form.value = { ...form.value, teamId: props.teamId }
})

watch(chosenTeamId, () => {
  stateId.value = none
})

watch(
  () => [form.value.title, form.value.loop, form.value.handOff],
  () => {
    errors.value = {}
  }
)

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

watch(
  () => readValue(readView(teams.value))?.items,
  list => {
    const first = firstTeam(list ?? [])

    if (form.value.teamId === '' && first !== undefined) form.value = { ...form.value, teamId: first }
  },
  { immediate: true }
)

const team = useAtomValue(() => teamAtom(props.workspaceId)(chosenTeamId.value))

const repositories = useAtomValue(() => repositoriesAtom(props.workspaceId))

const templates = useAtomValue(() => taskTemplatesAtom(props.workspaceId)(chosenTeamId.value))

const types = useAtomValue(() => taskTypesAtom(props.workspaceId))

const labels = useAtomValue(() => labelsAtom(props.workspaceId))

const projects = useAtomValue(() => missionsAtom(props.workspaceId))

const loops = useAtomValue(() => taskLoopsAtom(props.workspaceId)(form.value.teamId))

const templateList = computed(() => readValue(readView(templates.value))?.items ?? [])

const templateId = computed({
  get: () => form.value.templateId ?? none,
  set: (value: string) => {
    const before = form.value.acceptanceCriteria

    form.value = applyTemplate(
      form.value,
      templateList.value.find(template => template.id === value)
    )

    if (form.value.acceptanceCriteria.join('\n') !== before.join('\n')) moreOptions.value = true
  }
})

const templateItems = computed(() => [
  { label: 'No template', value: none },
  ...templateList.value.map(template => ({ label: template.name, value: template.id }))
])

const teamItems = computed(() =>
  (readValue(readView(teams.value))?.items ?? []).map(item => ({ label: `${item.name} (${item.key})`, value: item.id }))
)

const teamDetail = computed(() => readValue(readView(team.value)))

const goesToTriage = computed(() => {
  const chosenTeam = readValue(readView(teams.value))?.items.find(item => item.id === chosenTeamId.value)
  const triageOn = teamDetail.value?.states.some(state => state.category === 'triage') ?? false

  return triageOn && (props.fromTriage === true || chosenTeam?.isMember === false)
})

const type = computed(() => {
  const found = readValue(readView(types.value))?.items.find(item => item.id === form.value.typeId)

  if (found === undefined) return undefined

  const { isDefault: _, taskCount: __, ...shown } = found

  return shown
})

const chosenLabels = computed(() =>
  (readValue(readView(labels.value))?.items ?? []).filter(label => form.value.labelIds.includes(label.id))
)

const stateItems = computed(() => [
  { label: 'Team default', value: none },
  ...(teamDetail.value?.states ?? []).map(stateItem)
])

const assigneeItems = computed(() => [
  { label: 'No assignee', value: none },
  ...[...(teamDetail.value?.members ?? []), ...(teamDetail.value?.nonMembers ?? [])].map(person => ({
    label: person.name,
    value: person.id
  }))
])

const repositoryItems = computed(() => [
  { label: 'No repository', value: none },
  ...(readValue(readView(repositories.value))?.items ?? []).map(repository => ({ label: repository.name, value: repository.id }))
])

const projectItems = computed(() => [
  { label: `No ${missionCopy.nounLower}`, value: none },
  ...(readValue(readView(projects.value))?.items ?? []).map(project => ({ label: project.name, value: project.id }))
])

const loopItems = computed(() => [
  { label: 'Choose a Loop', value: none, disabled: true },
  ...(readValue(readView(loops.value))?.items ?? []).map(item => ({ label: item.title, value: item.id }))
])

const priorityItems = priorities.map(item => ({ label: item.label, value: item.value, icon: item.icon }))

const pending = computed(() => create.pending.value || createForLoop.pending.value || assignLoop.pending.value)

const failure = computed(() => create.failure.value || createForLoop.failure.value)

const toast = useToast()

const reset = () => {
  form.value = blankForm(chosenTeamId.value)
  priority.value = 'none'
  assigneeId.value = none
  stateId.value = none
  refused.value = undefined
}

const created = (task: { readonly key: string; readonly title: string }, handedTo?: string) => {
  toast.add({
    title: handedTo === undefined ? `${task.key} created` : `${task.key} created and handed to the ${handedTo} agent`,
    description: task.title,
    color: 'success',
    icon: 'i-lucide-circle-check',
    actions: [{ label: 'Open', to: `/work/tasks/${encodeURIComponent(task.key)}` }]
  })
  reset()

  if (!createMore.value) open.value = false
}

const chosen = (value: string) => (value === none ? undefined : value)

const loopTitle = (id: string) => loopItems.value.find(item => item.value === id)?.label ?? id

const submit = async () => {
  if (pending.value) return

  const submission = newTaskSubmission(form.value)

  if (!submission.ok) {
    errors.value = submission.errors

    return
  }

  const [assignee, state] = [chosen(assigneeId.value), chosen(stateId.value)]

  const task = {
    ...submission.task,
    ...(priority.value === 'none' ? undefined : { priority: priority.value }),
    ...(assignee === undefined ? undefined : { assigneeId: assignee }),
    ...(state === undefined ? undefined : { stateId: state }),
    ...(props.fromTriage === true ? { fromTriage: true } : undefined)
  }

  if (submission.loop === undefined) {
    if ((await create.run({ workspaceId: props.workspaceId, task })) && create.value.value) created(create.value.value)

    return
  }

  const handed = submission.loop

  if (!(await createForLoop.run({ workspaceId: props.workspaceId, task: { ...task, loop: handed } }))) return

  const result = createForLoop.value.value

  if (result === undefined) return

  if (result.refused === undefined) return created(result.task, loopTitle(handed))

  refused.value = { taskId: result.task.id, key: result.task.key, loop: handed, reason: result.refused.reason }
}

const retry = async () => {
  const stuck = refused.value

  if (stuck === undefined) return

  if (await assignLoop.run({ workspaceId: props.workspaceId, taskId: stuck.taskId, loop: stuck.loop }))
    return created({ key: stuck.key, title: form.value.title }, loopTitle(stuck.loop))

  refused.value = { ...stuck, reason: assignLoop.failure.value }
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="New task"
    description="Write down what needs doing."
    :dismissible="!pending"
    :ui="{ content: 'sm:max-w-2xl' }"
  >
    <template #body>
      <form
        id="create-task-form"
        class="space-y-4"
        novalidate
        @submit.prevent="submit"
        @keydown.meta.enter.prevent="submit"
        @keydown.ctrl.enter.prevent="submit"
      >
        <UAlert
          v-if="failure"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="The Task was not created"
          :description="failure"
          role="alert"
        />
        <UAlert
          v-if="refused"
          color="warning"
          variant="soft"
          icon="i-lucide-circle-alert"
          :title="`${refused.key} was created, but the ${loopTitle(refused.loop)} agent did not start`"
          :description="refused.reason"
          role="alert"
          :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', loading: assignLoop.pending.value, onClick: retry }]"
        />
        <div class="grid gap-4 sm:grid-cols-2">
          <UFormField label="Template" name="task-template" help="Copies its fields in; you can still change them.">
            <USelect v-model="templateId" :items="templateItems" class="w-full" />
          </UFormField>
          <UFormField label="Team" name="task-team" required>
            <USelect v-model="chosenTeamId" :items="teamItems" class="w-full" />
          </UFormField>
        </div>
        <UFormField label="Title" name="task-title" required :error="errors.title">
          <UInput v-model="title" autofocus class="w-full" placeholder="What needs doing?" maxlength="240" />
        </UFormField>
        <UFormField label="Description" name="task-description" hint="Markdown">
          <UTextarea v-model="body" :rows="3" autoresize class="w-full" placeholder="Describe the work." />
        </UFormField>
        <section
          v-if="similarItems.length > 0"
          aria-labelledby="create-task-similar-heading"
          class="space-y-2 rounded-md border border-default p-3"
        >
          <div class="flex flex-wrap items-center gap-2">
            <h3 id="create-task-similar-heading" class="text-xs font-semibold">Possibly the same work</h3>
            <UBadge
              v-if="similarView?.state === 'ready' && similarView.value.mode === 'lexical_only'"
              color="neutral"
              variant="soft"
              size="xs"
              :label="RelatedWorkLexicalNotice"
            />
          </div>
          <ul class="space-y-1 text-sm">
            <li v-for="item in similarItems" :key="item.id">
              <NuxtLink
                :to="item.link"
                target="_blank"
                rel="noopener"
                class="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 hover:bg-elevated"
                @click="onOpenSimilarItem(item)"
              >
                <UIcon name="i-lucide-circle-dot" class="size-4 shrink-0 text-muted" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate">{{ item.title }}</span>
              </NuxtLink>
            </li>
          </ul>
        </section>
        <UAlert
          v-if="goesToTriage"
          color="info"
          variant="soft"
          icon="i-lucide-inbox"
          :title="fromTriage ? 'This goes to Triage' : 'This goes to Triage: you are not in this Team'"
          description="A Team member accepts, declines or snoozes it from there."
        />
        <div class="grid gap-4 sm:grid-cols-2">
          <UFormField label="Priority" name="task-priority">
            <USelect v-model="priority" :items="priorityItems" class="w-full" />
          </UFormField>
          <UFormField label="Assignee" name="task-assignee">
            <USelect v-model="assigneeId" :items="assigneeItems" class="w-full" />
          </UFormField>
          <UFormField label="Type" name="task-type">
            <TaskTypePicker
              :workspace-id="workspaceId"
              :type-id="form.typeId"
              aria-label="Type"
              class="w-full"
              @change="chosenType => (form = editField(form, 'typeId', chosenType.id))"
            >
              <TaskTypeChip v-if="type" :type="type" />
              <span v-else class="text-sm text-muted">Workspace default</span>
            </TaskTypePicker>
          </UFormField>
          <UFormField label="Labels" name="task-labels">
            <TaskLabelPicker
              :workspace-id="workspaceId"
              :labels="chosenLabels"
              aria-label="Labels"
              class="w-full"
              @change="picked => (form = editField(form, 'labelIds', picked.map(label => label.id)))"
            >
              <TaskLabelChips v-if="chosenLabels.length > 0" :labels="chosenLabels" />
              <span v-else class="text-sm text-muted">No labels</span>
            </TaskLabelPicker>
          </UFormField>
        </div>
        <div class="space-y-3 rounded-md border border-default p-3">
          <USwitch v-model="handOff" label="Hand to an agent" description="Starts the Loop's Run on the Task as soon as it exists." />
          <UFormField v-if="handOff" label="Loop" name="task-loop" required :error="errors.loop">
            <USelect v-model="loop" :items="loopItems" class="w-full" />
          </UFormField>
        </div>
        <UCollapsible v-model:open="moreOptions">
          <UButton
            label="More options"
            color="neutral"
            variant="link"
            :trailing-icon="moreOptions ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
            class="px-0"
          />
          <template #content>
            <div class="grid gap-4 pt-3 sm:grid-cols-2">
              <UFormField label="State" name="task-state">
                <USelect v-model="stateId" :items="stateItems" class="w-full" />
              </UFormField>
              <UFormField :label="missionCopy.noun" name="task-project">
                <USelect v-model="projectId" :items="projectItems" class="w-full" />
              </UFormField>
              <UFormField label="Repository" name="task-repository">
                <USelect v-model="repoBindingId" :items="repositoryItems" class="w-full" />
              </UFormField>
              <UFormField
                label="Promise"
                name="task-promise"
                help="What is true once the Task is done, in one sentence."
                class="sm:col-span-2"
              >
                <UInput v-model="promise" class="w-full" />
              </UFormField>
              <UFormField
                label="Acceptance criteria"
                name="task-criteria"
                hint="One per line"
                help="Agents check their work against them."
                class="sm:col-span-2"
              >
                <UTextarea v-model="criteria" :rows="2" autoresize class="w-full" />
              </UFormField>
              <UFormField
                label="Out of scope"
                name="task-out-of-scope"
                hint="One per line"
                help="The cases the Task does not handle."
                class="sm:col-span-2"
              >
                <UTextarea v-model="outOfScope" :rows="2" autoresize class="w-full" />
              </UFormField>
            </div>
          </template>
        </UCollapsible>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full flex-wrap items-center justify-between gap-3">
        <USwitch v-model="createMore" label="Create more" />
        <div class="flex gap-2">
          <UButton label="Cancel" color="neutral" variant="ghost" :disabled="pending" :title="pending ? 'Wait until the Task is created' : undefined" @click="open = false" />
          <UButton v-if="refused" label="Done" color="neutral" variant="outline" @click="open = false" />
          <CommonShortcutTip v-else text="Create task" :keys="['meta', 'enter']">
            <UButton type="submit" form="create-task-form" label="Create task" :loading="pending" />
          </CommonShortcutTip>
        </div>
      </div>
    </template>
  </UModal>
</template>
