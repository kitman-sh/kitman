<script setup lang="ts">
import { AsyncResult, Atom, injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { ProgramLoopList } from '@kitman/core'
import type { KitmanClientError, TeamTask } from '@kitman-sh/sdk/effect'
import { cannotStartWords } from '@kitman/core/start-needs'
import { waitingOnWords } from '@kitman/core/waiting-on'
import * as Exit from 'effect/Exit'
import { deletedTask, failureCode, readValue, readView, undoneMessage } from '~/utils/kitman-atoms'
import TriageActions from '~/components/triage/TriageActions.vue'
import { keyIsTaken } from '~/composables/use-task-list-keys'
import { changeTaskAtom, taskAtom, taskLoopsAtom, type TaskChange } from '~/utils/task-atoms'
import { branchName, currentTaskPath } from '~/utils/task-view'
import TaskAcceptanceCriteria from './TaskAcceptanceCriteria.vue'
import TaskLabelChips from './TaskLabelChips.vue'
import TaskMoveModal from './TaskMoveModal.vue'
import TaskOutOfScope from './TaskOutOfScope.vue'
import TaskPresence from './TaskPresence.vue'
import TaskPromise from './TaskPromise.vue'
import TaskProperties from './TaskProperties.vue'
import TaskRelations from './TaskRelations.vue'
import TaskRunsPanel from './TaskRunsPanel.vue'
import TaskStartRun from './TaskStartRun.vue'
import TaskSubTasks from './TaskSubTasks.vue'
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

const view = computed(() => readView(task.value))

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

const write = useAtomSet(() => changeTaskAtom(props.workspaceId)(ref_.value), { mode: 'promiseExit' })

const toast = useToast()

/** Changes the Task at once; a refused change is dropped and its error shown, unless `quietOn` names it. */
const change = (taskChange: TaskChange, quietOn?: string) => {
  const value = current.value

  if (value === undefined) return Promise.resolve(undefined)

  return write({ task: value, change: taskChange }).then(exit => {
    if (Exit.isFailure(exit) && (quietOn === undefined || failureCode(exit.cause) !== quietOn))
      toast.add({
        title: 'The change was not saved',
        description: undoneMessage(exit.cause),
        color: 'error',
        icon: 'i-lucide-circle-alert'
      })

    return exit
  })
}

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
        <UButton
          size="sm"
          color="neutral"
          variant="ghost"
          :icon="copied ? 'i-lucide-check' : 'i-lucide-git-branch'"
          :label="copied ? 'Copied' : 'Copy branch name'"
          :ui="{ label: 'max-md:sr-only' }"
          @click="copyBranchName(view.value)"
        />
        <UButton
          size="sm"
          color="neutral"
          variant="ghost"
          icon="i-lucide-arrow-right-left"
          label="Move to Team…"
          :ui="{ label: 'max-md:sr-only' }"
          :aria-keyshortcuts="inPane ? undefined : 'M'"
          @click="moveOpen = true"
        />
        <TaskStartRun :workspace-id="workspaceId" :task="view.value" />
      </div>
    </header>
    <div class="kitman-task-body">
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
      <TaskDescription :task="view.value" :change="change" :reload="reload" />
      <TaskPromise :task="view.value" :change="change" />
      <TaskAcceptanceCriteria :task="view.value" :change="change" />
      <TaskOutOfScope :task="view.value" :change="change" />
      <TaskSubTasks :workspace-id="workspaceId" :task="view.value" />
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
  </article>
</template>
