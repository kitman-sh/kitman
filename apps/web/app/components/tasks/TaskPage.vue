<script setup lang="ts">
import { AsyncResult, Atom, AtomRegistry, injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { ProgramLoopList } from '@kitman/core'
import type { KitmanClientError, TeamTask } from '@kitman-sh/sdk/effect'
import { cannotStartWords } from '@kitman/core/start-needs'
import { waitingOnWords } from '@kitman/core/waiting-on'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { deletedTask, failureCode, readValue, readView, undoneMessage } from '~/utils/kitman-atoms'
import TriageActions from '~/components/triage/TriageActions.vue'
import { keyIsTaken } from '~/composables/use-task-list-keys'
import {
  applyTaskChange,
  changeTaskAtom,
  taskAtom,
  taskLoopsAtom,
  type TaskChange,
  type TaskChangeFrom,
  type TaskChangeOutcome
} from '~/utils/task-atoms'
import { branchName, currentTaskPath } from '~/utils/task-view'
import RelatedWork from '~/components/RelatedWork.vue'
import FeedbackSimilar from './FeedbackSimilar.vue'
import TaskAcceptanceCriteria from './TaskAcceptanceCriteria.vue'
import TaskDelivery from './TaskDelivery.vue'
import TaskLabelChips from './TaskLabelChips.vue'
import TaskMoveModal from './TaskMoveModal.vue'
import TaskOutOfScope from './TaskOutOfScope.vue'
import TaskPresence from './TaskPresence.vue'
import TaskPromise from './TaskPromise.vue'
import TaskProperties from './TaskProperties.vue'
import TaskRelations from './TaskRelations.vue'
import TaskRelationSuggestions from './TaskRelationSuggestions.vue'
import TaskRunsPanel from './TaskRunsPanel.vue'
import TaskStartRun from './TaskStartRun.vue'
import TaskSubTasks from './TaskSubTasks.vue'
import TaskTagsPanel from './TaskTagsPanel.vue'
import TaskTimeline from './TaskTimeline.vue'

// The description's editor (Tiptap, ProseMirror, markdown) is most of the page's code; the rest renders while it loads.
const TaskDescription = defineAsyncComponent(() => import('./TaskDescription.vue'))

/**
 * In a pane the list's URL stays put, so an old key is not replaced in it. `hideTriage` leaves out the Triage action
 * bar where the page around it shows its own.
 */
const props = defineProps<{ workspaceId: string; routeKey: string; inPane?: boolean; hideTriage?: boolean }>()

/** The id or key the Task was read by; replacing an old key in the URL keeps reading it. */
const ref_ = ref(props.routeKey)

const task = useAtomValue(() => taskAtom(props.workspaceId)(ref_.value))

const stored = computed(() => readView(task.value))

/** A change waiting behind another write, shown on its Task until it is written. */
type Waiting = { readonly taskId: string; readonly change: TaskChange }

const waiting = shallowRef<readonly Waiting[]>([])

const view = computed(() => {
  const read = stored.value

  if (read.state !== 'ready' && read.state !== 'stale') return read

  const shown = waiting.value.filter(entry => entry.taskId === read.value.id)

  return shown.length === 0
    ? read
    : { ...read, value: shown.reduce((value, entry) => applyTaskChange(value, entry.change), read.value) }
})

const current = computed(() => readValue(view.value))

/** Why no Task is shown: the key was given to a Task that was deleted, or never given. */
const missing = computed(() => {
  const result = task.value

  if (!AsyncResult.isFailure(result) || failureCode(result.cause) !== 'TaskNotFound') return undefined

  return deletedTask(result.cause)
    ? {
        icon: 'i-lucide-file-x',
        title: 'This Task is gone',
        description: 'It was deleted, or you followed a link to a Task that never existed.'
      }
    : {
        icon: 'i-lucide-file-question-mark',
        title: 'No Task with this key',
        description: `No Task has the key ${ref_.value}. Check the link, or find the Task from its Team.`
      }
})

watchEffect(() => {
  if (missing.value !== undefined && !props.inPane)
    showError({ statusCode: 404, statusMessage: missing.value.title, message: missing.value.description })
})

/** The key the page was opened by, once the Task has moved Team and so has another one. */
const movedFrom = ref<string>()

const wide = useWideLayout()

watch(
  () => props.routeKey,
  key => {
    if (key !== current.value?.key) ref_.value = key
  }
)

const router = useRouter()

watch(current, value => {
  const path = value === undefined || props.inPane ? undefined : currentTaskPath(props.routeKey, value)

  if (path === undefined) return

  if (/^[A-Z][A-Z0-9]*-\d+$/u.test(props.routeKey)) movedFrom.value = props.routeKey
  void router.replace(path)
})

if (!props.inPane)
  useSeoMeta({ title: () => (current.value === undefined ? 'Task' : `${current.value.key} ${current.value.title}`) })

const registry = injectRegistry()

const reload = () => registry.refresh(taskAtom(props.workspaceId)(ref_.value))

// Keeps the shown Task's change atom mounted between writes.
useAtomSet(() => changeTaskAtom(props.workspaceId)(ref_.value))

const toast = useToast()

type Target = { readonly atom: ReturnType<ReturnType<typeof changeTaskAtom>>; readonly task: TeamTask }

const send = (target: Target, taskChange: TaskChange, quietOn?: string): Promise<TaskChangeOutcome> => {
  const release = registry.mount(target.atom)

  registry.set(target.atom, { task: target.task, change: taskChange })

  return Effect.runPromiseExit(AtomRegistry.getResult(registry, target.atom, { suspendOnWaiting: true }))
    .then(exit => {
      if (Exit.isFailure(exit) && (quietOn === undefined || failureCode(exit.cause) !== quietOn))
        toast.add({
          title: 'The change was not saved',
          description: undoneMessage(exit.cause),
          color: 'error',
          icon: 'i-lucide-circle-alert'
        })

      return exit
    })
    .finally(release)
}

let lastWrite: Promise<unknown> = Promise.resolve()

/** Each Task's value as its last write here left it, for a write sent once the page shows another Task. */
const written = new Map<string, TeamTask>()

/** The Task `task` is now, as far as this page knows: `read` is the Task's own atom, kept live while its change waits. */
const latest = (task: TeamTask, read: ReturnType<ReturnType<typeof taskAtom>>) => {
  const live = readValue(readView(registry.get(read)))
  const saved = written.get(task.id)
  const known = live?.id === task.id ? live : task

  // A write's result can be newer than the Task's atom, which is read again after it.
  return saved !== undefined && saved.revision > known.revision ? saved : known
}

/**
 * Writes the change `make` works out from the Task it was asked on, as it is when written, even once the page shows
 * another Task. Changes are written one at a time, so each resolves with its own result; `shown` shows on that Task
 * until it is written.
 */
const queue = (make: TaskChangeFrom, shown?: TaskChange, quietOn?: string): Promise<TaskChangeOutcome> => {
  const task = readValue(stored.value)

  if (task === undefined) return Promise.resolve(undefined)

  const atom = changeTaskAtom(props.workspaceId)(ref_.value)
  const read = taskAtom(props.workspaceId)(ref_.value)
  const releaseRead = registry.mount(read)
  const entry = shown === undefined ? undefined : { taskId: task.id, change: shown }

  if (entry !== undefined) waiting.value = [...waiting.value, entry]

  const outcome = lastWrite.then(() => {
    waiting.value = waiting.value.filter(other => other !== entry)

    const target = { atom, task: latest(task, read) }
    const made = make(target.task)

    if (made === undefined) return undefined

    return send(target, made, quietOn).then(exit => {
      if (exit !== undefined && Exit.isSuccess(exit)) written.set(exit.value.id, exit.value)

      return exit
    })
  })

  void outcome.finally(releaseRead).catch(() => undefined)
  lastWrite = outcome.catch(() => undefined)

  return outcome
}

/** Changes the Task shown, showing the change at once; a refused change is dropped and its error shown, unless `quietOn` names it. */
const change = (taskChange: TaskChange, quietOn?: string) => queue(() => taskChange, taskChange, quietOn)

/** Changes the Task shown by what `make` works out from it once the writes before it are done. */
const changeFrom = (make: TaskChangeFrom) => queue(make)

const title = ref('')

watch(
  () => current.value?.title,
  value => {
    title.value = value ?? ''
  },
  { immediate: true }
)

const saveTitle = () => {
  const value = title.value.trim()

  if (value.length === 0 || value === current.value?.title) {
    title.value = current.value?.title ?? ''

    return
  }

  return change({ kind: 'edit', edit: { title: value } })
}

const { copy, copied } = useClipboard()

const copyBranchName = (value: TeamTask) => copy(branchName(value))

const moveOpen = ref(false)

const mainColumn = useTemplateRef<HTMLElement>('mainColumn')

/** In a pane, M is the list's, for its focused row. */
const onKey = (event: KeyboardEvent) => {
  if (props.inPane || keyIsTaken(event) || event.key.toLowerCase() !== 'm' || current.value === undefined) return

  event.preventDefault()
  moveOpen.value = true
}

onMounted(() => window.addEventListener('keydown', onKey))

const paletteTask = usePaletteTask()

const noLoops = Atom.make(AsyncResult.initial<ProgramLoopList, KitmanClientError>(true))

const loops = useAtomValue(() =>
  current.value === undefined ? noLoops : taskLoopsAtom(props.workspaceId)(current.value.team.id)
)

const hasLoop = computed(() => (readValue(readView(loops.value))?.items.length ?? 0) > 0)

watch(
  [current, hasLoop],
  ([value, loopable]) => {
    if (value !== undefined)
      paletteTask.value = {
        id: value.id,
        key: value.key,
        title: value.title,
        teamKey: value.team.key,
        hasLoop: loopable
      }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)

  if (paletteTask.value?.id === current.value?.id) paletteTask.value = undefined
})
</script>

<template>
  <div v-if="view.state === 'loading'" class="kitman-task-page" aria-busy="true" aria-label="Loading the Task">
    <div class="kitman-task-body">
      <USkeleton class="h-5 w-24" />
      <USkeleton class="h-7 w-1/2" />
      <USkeleton class="h-4 w-11/12" />
      <USkeleton class="h-4 w-4/5" />
      <USkeleton class="h-4 w-2/3" />
    </div>
  </div>
  <UEmpty
    v-else-if="missing"
    :icon="missing.icon"
    :title="missing.title"
    :description="missing.description"
    :actions="[{ label: 'Teams', color: 'neutral', variant: 'outline', to: '/work/teams' }]"
  />
  <UEmpty
    v-else-if="view.state === 'failed'"
    icon="i-lucide-circle-alert"
    title="The Task could not be read"
    :description="view.message"
    :actions="[
      { label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload },
      { label: 'Teams', color: 'neutral', variant: 'ghost', to: '/work/teams' }
    ]"
  />
  <article v-else class="kitman-task-page" :class="{ 'kitman-task-page-in-pane': inPane }">
    <header class="kitman-task-bar">
      <CommonBreadcrumbs
        :items="[
          { label: view.value.team.name, to: `/work/teams/${encodeURIComponent(view.value.team.key)}` },
          { label: view.value.key }
        ]"
      />
      <div class="kitman-task-tools">
        <TaskPresence :workspace-id="workspaceId" :task-id="view.value.id" :team-id="view.value.team.id" />
        <UTooltip :text="copied ? 'Copied' : 'Copy branch name'">
          <UButton
            size="sm"
            color="neutral"
            variant="ghost"
            :icon="copied ? 'i-lucide-check' : 'i-lucide-git-branch'"
            :label="copied ? 'Copied' : 'Copy branch name'"
            class="shrink-0"
            :ui="{ label: 'max-md:sr-only' }"
            @click="copyBranchName(view.value)"
          />
        </UTooltip>
        <UButton
          v-if="view.value.state.category !== 'triage'"
          size="sm"
          color="neutral"
          variant="ghost"
          icon="i-lucide-arrow-right-left"
          label="Move to Team…"
          class="shrink-0"
          :aria-keyshortcuts="inPane ? undefined : 'M'"
          @click="moveOpen = true"
        />
        <TaskStartRun :workspace-id="workspaceId" :task="view.value" :column="mainColumn" />
      </div>
    </header>
    <CommonMainActionScope taken>
      <div ref="mainColumn" class="kitman-task-body">
        <UAlert
          v-if="view.value.waitingOn"
          color="neutral"
          variant="soft"
          icon="i-lucide-hourglass"
          :title="`Waiting on ${waitingOnWords(view.value.waitingOn)}`"
          description="It starts by itself once these are done, or use Start run to start it anyway."
        />
        <UAlert
          v-if="view.value.cannotStart"
          color="warning"
          variant="soft"
          icon="i-lucide-circle-alert"
          :title="`Agents cannot start it: ${cannotStartWords(view.value.cannotStart)}`"
          description="Use Start run to choose and start it yourself."
        />
        <UAlert
          v-if="view.state === 'stale'"
          color="warning"
          variant="soft"
          icon="i-lucide-cloud-off"
          title="Showing the Task as last read"
          :description="view.message"
          :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
        />
        <UAlert
          v-if="movedFrom"
          color="info"
          variant="soft"
          icon="i-lucide-arrow-right-left"
          :title="`${movedFrom} moved to ${view.value.team.name} and is now ${view.value.key}`"
          description="Links to the old key still lead here."
          close
          @update:open="movedFrom = undefined"
        />
        <div>
          <label for="task-title" class="sr-only">Title</label>
          <UTextarea
            id="task-title"
            v-model="title"
            variant="ghost"
            size="xl"
            :rows="1"
            autoresize
            maxlength="240"
            class="w-full"
            :ui="{ base: 'kitman-task-heading resize-none px-0' }"
            @blur="saveTitle"
            @keydown.enter.prevent="saveTitle"
            @keydown.escape="title = view.value.title"
          />
          <TaskLabelChips :labels="view.value.labels" />
        </div>
        <TriageActions
          v-if="view.value.state.category === 'triage' && !hideTriage"
          :workspace-id="workspaceId"
          :task="view.value"
        />
        <TaskRunsPanel :workspace-id="workspaceId" :task="view.value" />
        <TaskTagsPanel :workspace-id="workspaceId" :task="view.value" />
        <TaskDelivery :task="view.value" :workspace-id="workspaceId" />
        <TaskDescription :task="view.value" :change="change" :reload="reload" />
        <TaskPromise :task="view.value" :change="change" />
        <TaskAcceptanceCriteria :task="view.value" :change="changeFrom" />
        <TaskOutOfScope :task="view.value" :change="changeFrom" />
        <TaskSubTasks :workspace-id="workspaceId" :task="view.value" />
        <TaskRelationSuggestions :workspace-id="workspaceId" :task="view.value" />
        <FeedbackSimilar
          v-if="view.value.creator.type === 'system' && view.value.creator.id === 'kitman_feedback'"
          :workspace-id="workspaceId"
          :task="view.value"
        />
        <RelatedWork :workspace-id="workspaceId" kind="task" :id="view.value.id" />
      </div>
      <details class="kitman-task-side" :open="(wide && !inPane) || undefined">
        <summary>
          Properties
          <UIcon name="i-lucide-chevron-down" class="kitman-task-side-chevron size-4" aria-hidden="true" />
        </summary>
        <TaskProperties :workspace-id="workspaceId" :task="view.value" :change="change" />
        <TaskRelations :workspace-id="workspaceId" :task="view.value" class="kitman-task-side-relations" />
      </details>
      <TaskTimeline :workspace-id="workspaceId" :task="view.value" class="kitman-task-activity" />
      <TaskMoveModal v-model:open="moveOpen" :workspace-id="workspaceId" :task="view.value" />
    </CommonMainActionScope>
  </article>
</template>
