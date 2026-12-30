<script setup lang="ts">
import { AsyncResult, Atom, useAtomValue } from '@effect/atom-vue'
import type { KitmanClientError, TeamTask } from '@kitman-sh/sdk/effect'
import type { Run, RunActionList, RunActionSummary, RunActionTaken, RunGraphNode, RunShow, Task } from '@kitman/core'
import { checkStallWords } from '@kitman/core/check-stall'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { DropdownMenuItem } from '@nuxt/ui'
import TaskLaunchDialog from '~/components/tasks/TaskLaunchDialog.vue'
import TaskLoopMenu from '~/components/tasks/TaskLoopMenu.vue'
import PmRatings from '~/components/pm/PmRatings.vue'
import { browserFetchJson, refusedForBlockers } from '~/utils/browser-request'
import { awaitedApproval } from '~/utils/change-request-approval'
import { readValue, readView } from '~/utils/kitman-atoms'
import {
  graphNodesById,
  graphOffers,
  hostRequestBanner,
  type QuestionBanner,
  runBanner,
  runFindings,
  runGraphEnd,
  runHeaderFacts,
  runOverflowActions,
  runPauseAction,
  runPrimaryAction
} from '~/utils/run-page'
import { opensOnPlan, planReviewState, planRevisions } from '~/utils/plan-review'
import { taskAtom } from '~/utils/task-atoms'
import { reusedDescription } from '~/utils/task-runs'
import { runQuestionView, type QuestionView } from '~/utils/questionnaire'
import { graphLines, type GraphLines } from '~/utils/run-needs'
import { runFinished, runStatus } from '~/utils/run-status'
import { taskPath } from '~~/shared/types/canonical-routes'
import { firstAttempt, liveStep } from '~/utils/step-view'
import {
  actorWords,
  alignmentColor,
  alignmentLabel,
  evidenceByStep,
  neverRanLabel,
  runsAndAbove,
  runsChangedBelow,
  runTimeline,
  testsNeverRan
} from '~/utils/run-timeline'

const props = defineProps<{ readonly runId: string }>()

const config = useRuntimeConfig()

const runUrl = (path = '', runId = props.runId) =>
  `${config.public.kitmanApiBaseUrl}/v1/runs/${encodeURIComponent(runId)}${path}`

const showQuery = useQuery<RunShow>({
  queryKey: computed(() => ['kitman', 'run', props.runId, 'overview']),
  enabled: useHydratedQueryEnabled(() => props.runId.length > 0),
  queryFn: ({ signal }) => browserFetchJson<RunShow>('showRun', runUrl('/overview'), { credentials: 'include', signal })
})

const actionsQuery = useQuery<RunActionList>({
  queryKey: computed(() => ['kitman', 'run', props.runId, 'actions']),
  enabled: useHydratedQueryEnabled(() => props.runId.length > 0),
  queryFn: ({ signal }) =>
    browserFetchJson<RunActionList>('listRunActions', runUrl('/actions'), { credentials: 'include', signal })
})

const shown = computed(() => showQuery.data.value)

const run = computed(() => shown.value?.run)

const taskId = computed(() => run.value?.taskId)

const taskQuery = useQuery<Task>({
  queryKey: computed(() => ['kitman', 'task', taskId.value]),
  enabled: useHydratedQueryEnabled(() => taskId.value !== undefined),
  queryFn: ({ signal }) =>
    browserFetchJson<Task>('getTask', `${config.public.kitmanApiBaseUrl}/v1/tasks/${encodeURIComponent(taskId.value ?? '')}`, {
      credentials: 'include',
      signal
    })
})

const task = computed(() => taskQuery.data.value)

const timeline = computed(() => (shown.value === undefined ? [] : runTimeline(shown.value)))

const evidence = computed(() => evidenceByStep(shown.value?.evidence ?? []))

const actions = computed(() => actionsQuery.data.value?.items ?? [])

const now = useNow({ interval: 30_000 })

const state = computed(() => shown.value?.display.state ?? 'queued')

const status = computed(() => runStatus(state.value))

const finished = computed(() => runFinished(state.value))

const crumbs = computed(() => [
  { label: 'Runs', to: '/runs' },
  ...(taskId.value === undefined
    ? []
    : [{ label: task.value?.taskKey ?? task.value?.title ?? 'Task', to: taskPath(task.value?.taskKey ?? taskId.value) }]),
  { label: 'Run' }
])

const { copy: copyBranch, copied: branchCopied } = useClipboard()

const facts = computed(() => (shown.value === undefined ? undefined : runHeaderFacts(shown.value, task.value, now.value)))

/** The Question a push notification links to. */
const linkedQuestion = computed(() => (RuntimeType.isString(route.query.question) ? route.query.question : undefined))

const banner = computed(() => (shown.value === undefined ? undefined : runBanner(shown.value, linkedQuestion.value)))

const hostBanner = computed(() =>
  shown.value === undefined ? undefined : hostRequestBanner(shown.value, linkedQuestion.value)
)

const noTask = Atom.make(AsyncResult.initial<TeamTask, KitmanClientError>(true))

/** Read only for a Partial Run: it cannot resume, so its next Run starts on its Task. */
const partialTask = useAtomValue(() =>
  state.value === 'partial' && run.value?.taskId !== undefined
    ? taskAtom(run.value.workspaceId)(run.value.taskId)
    : noTask
)

const nextRunTask = computed(() => (state.value === 'partial' ? readValue(readView(partialTask.value)) : undefined))

const nextRun = useTaskRunStart(() => run.value?.workspaceId ?? '')

const nextLoopMenuOpen = ref(false)

const nextRunAsking = computed({
  get: () => nextRun.ask.value !== undefined,
  set: value => {
    if (!value) nextRun.ask.value = undefined
  }
})

/** A Partial Run without a Task starts its next Run from the New run dialog, on the Loop chosen. */
const taskless = computed(() => state.value === 'partial' && run.value !== undefined && run.value.taskId === undefined)

const newRun = ref<{ readonly loop: string | undefined }>()

const canRunAgain = computed(() => nextRunTask.value !== undefined || taskless.value)

function runAgain(loop = run.value?.loopId) {
  if (pending.value || nextRun.starting.value !== undefined) return

  if (nextRunTask.value !== undefined) void nextRun.start(nextRunTask.value, loop)
  else if (taskless.value) newRun.value = { loop }
}

const primary = computed(() => runPrimaryAction(state.value, actions.value, canRunAgain.value))

const primaryVariant = useMainActionVariant(() => primary.value !== undefined && primary.value.kind !== 'stop')

provideMainAction(() => primary.value !== undefined && primary.value.kind !== 'stop')

provideMainActionGroup()

const pauseAction = computed(() => runPauseAction(actions.value))

const people = useWorkspacePeople(() => run.value?.workspaceId ?? '')

const personId = useSignedInPersonId(computed(() => run.value?.workspaceId ?? ''))

const nameOf = (userId: string) => people.value.find(person => person.id === userId)?.name

/** A steer is sent to the Run while it runs, paused or not; one to its live agent goes from the Live tab. */
const steerable = computed(() => run.value?.status === 'running' && shown.value?.closures.length === 0)

const changeRequestId = computed(() => shown.value?.header.changeRequest?.id)

const awaited = computed(() => (shown.value === undefined ? undefined : awaitedApproval(shown.value)))

const offers = computed(() => (run.value === undefined ? [] : graphOffers(run.value, actions.value)))

const findings = computed(() => runFindings(shown.value?.findings ?? []))

const stepCount = computed(() => shown.value?.graph.columns.flat().length ?? 0)

const stepsCaption = computed(() => {
  if (stepCount.value === 0) return finished.value ? 'No Steps ran' : 'No Steps yet'

  const count = `${stepCount.value} Step${stepCount.value === 1 ? '' : 's'}${finished.value ? '' : ' so far'}`

  return `${count} · ${drawsOutline.value ? 'the Loop’s outline, with where the Run is' : 'in the order the Run reached them'}`
})

const outline = computed(() => shown.value?.graph.outline)

const graphSteps = computed(() => graphNodesById(shown.value?.graph))

const noSteps = { columns: [], needs: [] }

const lines = computed(() => {
  const requested = route.query.lines

  return shown.value === undefined
    ? undefined
    : graphLines(shown.value.graph, RuntimeType.isString(requested) ? requested : undefined)
})

const fileList = useRunFileList(() => props.runId)

/** How many files the Run kept; unknown without access to its repositories. */
const keptFiles = computed(() => {
  const listed = fileList.data.value

  return listed === undefined || !('files' in listed)
    ? undefined
    : listed.files.filter(file => file.status === 'available').length
})

const lineOptions = [
  { value: 'order', label: 'Order' },
  { value: 'dependencies', label: 'Dependencies' }
] as const satisfies readonly { readonly value: GraphLines; readonly label: string }[]

/** The outline, but the Steps reached with their dependency lines when those are asked for. */
const drawsOutline = computed(() => outline.value !== undefined && lines.value !== 'dependencies')

const drawLines = (value: GraphLines) =>
  router.replace({ query: { ...route.query, lines: value === 'order' ? undefined : value } })

const live = computed(() => {
  const node = shown.value === undefined ? undefined : liveStep(shown.value.graph.columns)
  const attempt = node === undefined ? undefined : firstAttempt(node.attempts, state.value)

  return node === undefined || attempt === undefined ? undefined : { node, attempt, running: node.status === 'running' }
})

const planned = computed(() => planRevisions(shown.value?.artifacts ?? []).length > 0)

const planState = computed(() =>
  shown.value === undefined ? undefined : planReviewState({ ...shown.value, status: shown.value.run.status })
)

const planWaiting = computed(() => planState.value?.kind === 'reviewing')

const planFirst = computed(() => planState.value !== undefined && opensOnPlan(planState.value))

const tabs = computed(() => [
  ...(planned.value ? [{ label: 'Plan', value: 'plan', ...(planWaiting.value ? { icon: 'i-lucide-message-square-quote' } : undefined) }] : []),
  { label: 'Steps', value: 'steps' },
  ...(live.value === undefined
    ? []
    : [
        {
          label: finished.value ? 'Transcript' : 'Live',
          value: 'live',
          ...(live.value.running ? { icon: 'i-lucide-radio' } : undefined)
        }
      ]),
  { label: 'Evidence', value: 'evidence', badge: shown.value?.evidence.length },
  { label: 'Files', value: 'files', badge: keptFiles.value },
  { label: 'Findings', value: 'findings', badge: findings.value.length },
  { label: 'Intent', value: 'intent' },
  { label: 'Timeline', value: 'timeline' }
])

const route = useRoute()

const router = useRouter()

const tab = computed<string>({
  get: () =>
    tabs.value.find(item => item.value === route.query.tab)?.value ??
    (RuntimeType.isString(route.query.file) ? 'files' : planFirst.value ? 'plan' : 'steps'),
  set: value =>
    router.replace({
      query: {
        ...route.query,
        ...(value === tab.value || value === 'steps'
          ? undefined
          : { step: undefined, stepRun: undefined, attempt: undefined, at: undefined }),
        tab: value === 'steps' && !planFirst.value ? undefined : value
      }
    })
})

/** Keeps the reviewer on the Plan tab, to see the planner revise or the Plan carry on, once the Run moves past them. */
function reviewAnswered() {
  tab.value = 'plan'
  refresh()
}

const refetchInTurn = useRefetchInTurn()

const parentsBelow = computed(
  () =>
    new Map([
      ...(shown.value?.children ?? []).map(child => [child.runId, props.runId] as const),
      ...(shown.value?.runsBelow ?? []).map(below => [below.runId, below.parentRunId] as const)
    ])
)

function refresh() {
  refreshWith([...parentsBelow.value.keys()])
}

function refreshWith(below: readonly string[]) {
  void refetchInTurn({ queryKey: ['kitman', 'run', props.runId, 'actions'] })
  void refetchInTurn({ queryKey: runFilesKey(props.runId) })
  void refetchInTurn({ queryKey: runNetworkHostsKey(props.runId) })

  if (awaited.value !== undefined)
    void refetchInTurn({ queryKey: ['kitman', 'change-request', awaited.value.changeRequestId] })

  for (const runId of [props.runId, ...below]) void refetchInTurn({ queryKey: ['kitman', 'run', runId, 'overview'] })
}

// The events of a Run this read is the first to name were dropped, also those that came while reading.
watch(
  () => (shown.value === undefined ? undefined : { runId: props.runId, parents: parentsBelow.value }),
  (read, before) => {
    if (read === undefined || before?.runId !== read.runId) return
    const unheard = [...read.parents.keys()].filter(runId => !before.parents.has(runId))

    if (unheard.length > 0) refreshWith(runsAndAbove(read.parents, unheard))
  }
)

// The Runs below may be in other Teams, so it hears the Workspace's.
const { live: connected } = useRunLiveRefresh({
  workspaceId: computed(() => run.value?.workspaceId ?? ''),
  teamId: computed(() => undefined),
  runIds: computed(() => [props.runId, ...parentsBelow.value.keys()]),
  refresh: events => refreshWith(runsChangedBelow(parentsBelow.value, events)),
  attached: refresh
})

const pending = ref(false)

/** The label of the action whose request is in flight. */
const pendingLabel = ref<string>()

const actionError = ref('')

/** The offer its Task's blockers refused, and what it asked. */
const blockedOffer = ref<{ readonly action: RunActionSummary; readonly body: JsonObject }>()

const stopConfirmationOpen = ref(false)

const closeOpen = ref(false)

const bannerView = useTemplateRef<{ focusAnswer: (id?: string) => void }>('bannerView')

const hostBannerView = useTemplateRef<{ focusAnswer: (id?: string) => void }>('hostBannerView')

const leadsWithLinked = (asking: { readonly questions: readonly { readonly id: string }[] } | undefined) =>
  linkedQuestion.value !== undefined && asking?.questions[0]?.id === linkedQuestion.value

watch(
  () =>
    leadsWithLinked(hostBanner.value)
      ? hostBannerView.value
      : banner.value?.kind === 'question' && leadsWithLinked(banner.value)
        ? bannerView.value
        : undefined,
  view => view?.focusAnswer(),
  { flush: 'post' }
)

async function act(label: string, request: () => Promise<void>) {
  if (pending.value || nextRun.starting.value !== undefined) return
  pending.value = true
  pendingLabel.value = label
  actionError.value = ''
  blockedOffer.value = undefined

  try {
    await request()
    refresh()
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : `${label} failed.`
  } finally {
    pending.value = false
    pendingLabel.value = undefined
  }
}

const busy = computed(() => pending.value || nextRun.starting.value !== undefined)

const primaryLoading = computed(() =>
  primary.value?.kind === 'rerun'
    ? nextRun.starting.value !== undefined && nextRun.starting.value === run.value?.loopId
    : pending.value && pendingLabel.value === primary.value?.label
)

const anotherLoopLoading = computed(
  () => nextRun.starting.value !== undefined && nextRun.starting.value !== run.value?.loopId
)

const waitTitle = (loading: boolean) => (busy.value && !loading ? 'Wait for the other action to finish' : undefined)

const post = <A,>(operation: string, path: string, body: JsonObject = {}, runId = props.runId) =>
  browserFetchJson<A>(operation, runUrl(path, runId), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })

const runHeading = useTemplateRef<HTMLElement>('runHeading')

/** Back to the control the prompt opened from, or the heading when a stopped Run no longer has it. */
const focusRunControl = () => {
  const control = primary.value?.kind === 'stop' ? '.kitman-run-primary' : '[aria-label="More actions"]'

  return nextTick(() =>
    (document.querySelector<HTMLElement>(`.kitman-run-actions ${control}:not([disabled])`) ?? runHeading.value)?.focus()
  )
}

async function stop() {
  await act('Stop', async () => {
    await post('stopRun', '/stop', { idempotencyKey: crypto.randomUUID() })
    stopConfirmationOpen.value = false
  })

  if (!stopConfirmationOpen.value) return focusRunControl()

  await nextTick()
  document.querySelector<HTMLElement>('.kitman-run-stop [data-confirm-keep]')?.focus()
}

function keepRunning() {
  stopConfirmationOpen.value = false

  return focusRunControl()
}

/** Leaves focus on the Stop prompt a menu item opened, instead of the menu's trigger. */
const keepFocusOnStopPrompt = (event: Event) => {
  if (stopConfirmationOpen.value) event.preventDefault()
}

function pause() {
  return act('Pause', async () => {
    await post<Run>('pauseRun', '/pause')
  })
}

// The Runner reports a live Session's steers without a Run change to refresh on, so look again while one is pending.
useIntervalFn(
  () => {
    if (shown.value?.steers.some(steer => steer.delivery === 'queued' && steer.step !== undefined))
      void showQuery.refetch({ cancelRefetch: false })
  },
  5_000
)

function take(action: RunActionSummary) {
  switch (action.kind) {
    case 'stop':
      stopConfirmationOpen.value = true

      return
    case 'pause':
      return pause()
    case 'resume':
      return act('Resume', async () => {
        await post<Run>('resumeRun', '/resume')
      })
    case 'offer':
      return takeOffer(action)
  }
}

const toast = useToast()

function takeOffer(action: RunActionSummary, body: JsonObject = {}) {
  return act(action.title, async () => {
    try {
      const taken = await post<RunActionTaken>('takeRunAction', `/actions/${encodeURIComponent(action.id)}`, body)

      if (taken.reused === true)
        toast.add({
          title: 'Its Task already has a Build running',
          description: reusedDescription(taken.run.id),
          color: 'success',
          icon: 'i-lucide-play',
          actions: [{ label: 'Start a fresh one', onClick: () => void takeOffer(action, { ...body, fresh: true }) }]
        })

      await navigateTo(`/runs/${encodeURIComponent(taken.run.id)}`)
    } catch (error) {
      if (refusedForBlockers(error)) blockedOffer.value = { action, body }

      throw error
    }
  })
}

function lead() {
  switch (primary.value?.kind) {
    case 'answer':
      bannerView.value?.focusAnswer()

      return
    case 'stop':
      stopConfirmationOpen.value = true

      return
    case 'offer':
      return takeOffer(primary.value.action)
    case 'rerun':
      return runAgain()
    case 'retry':
    case 'resume':
      return act(primary.value.label, async () => {
        await post<Run>('resumeRun', '/resume')
      })
  }
}

const menu = computed<DropdownMenuItem[]>(() => [
  ...runOverflowActions(state.value, actions.value).map(action => ({
    label: action.title,
    icon:
      action.kind === 'stop'
        ? 'i-lucide-square'
        : action.kind === 'pause'
          ? 'i-lucide-pause'
          : action.kind === 'resume'
            ? 'i-lucide-rotate-ccw'
            : 'i-lucide-play',
    onSelect: () => take(action)
  })),
  ...(primary.value?.kind === 'offer' && canRunAgain.value
    ? [{ label: 'Run again', icon: 'i-lucide-rotate-ccw', disabled: busy.value, onSelect: () => runAgain() }]
    : []),
  ...(run.value?.parentRunId === undefined
    ? [{ label: 'Close the Run…', icon: 'i-lucide-circle-check', onSelect: () => (closeOpen.value = true) }]
    : [])
])

const primaryIcon = {
  answer: 'i-lucide-message-circle-question',
  retry: 'i-lucide-rotate-ccw',
  resume: 'i-lucide-play',
  stop: 'i-lucide-square',
  offer: 'i-lucide-play',
  rerun: 'i-lucide-rotate-ccw'
} as const satisfies Record<NonNullable<typeof primary.value>['kind'], string>

const severityColor = { blocker: 'error', major: 'warning', minor: 'neutral' } as const

/** The Step the Step view shows, kept in the URL so a link opens it. */
const openStep = computed(() => {
  const { step, stepRun } = route.query

  return RuntimeType.isString(step)
    ? { nodeId: step, runId: RuntimeType.isString(stepRun) ? stepRun : props.runId }
    : undefined
})

/** The Transcript entry a search result opens the Step at. */
const openedAt = computed(() => {
  const { attempt, at } = route.query
  const sequence = Number(at)

  return RuntimeType.isString(attempt) && Number.isInteger(sequence) && sequence >= 1
    ? { attemptId: attempt, at: sequence }
    : undefined
})

const stepQuery = (step?: { readonly nodeId: string; readonly runId: string }) => ({
  ...route.query,
  attempt: undefined,
  at: undefined,
  step: step?.nodeId,
  stepRun: step === undefined || step.runId === props.runId ? undefined : step.runId
})

async function closeStep() {
  const closed = openStep.value
  await router.replace({ query: stepQuery() })

  if (closed === undefined) return
  await nextTick()
  document
    .querySelector<HTMLElement>(
      `[data-step-run="${CSS.escape(closed.runId)}"][data-step-node="${CSS.escape(closed.nodeId)}"]`
    )
    ?.focus()
}

function selectStep(node: RunGraphNode, runId: string) {
  if (openStep.value?.nodeId === node.id && openStep.value.runId === runId) return closeStep()

  return router.replace({ query: stepQuery({ nodeId: node.id, runId }) })
}

const stepRetryable = computed(() => openStep.value?.runId === props.runId && actions.value.some(action => action.kind === 'resume'))

const stepRetryError = ref('')

watch(openStep, () => (stepRetryError.value = ''))

async function retryStep() {
  if (pending.value) return
  await act('Retry', async () => {
    await post<Run>('resumeRun', '/resume')
  })
  stepRetryError.value = actionError.value
}

const questionViews = (asking: QuestionBanner) => {
  const showing = shown.value

  return showing === undefined ? undefined : asking.questions.map(question => runQuestionView(showing, question, task.value))
}

const bannerQuestions = computed(() => (banner.value?.kind === 'question' ? questionViews(banner.value) : undefined))

const hostQuestions = computed(() => (hostBanner.value === undefined ? undefined : questionViews(hostBanner.value)))

const inHostBanner = (id: string) => hostQuestions.value?.some(view => view.id === id) === true

const inBanner = (id: string) => inHostBanner(id) || bannerQuestions.value?.some(view => view.id === id) === true

const focusBannerAnswer = (id: string) => (inHostBanner(id) ? hostBannerView : bannerView).value?.focusAnswer(id)

/** An open Question the banner does not ask, answered where the timeline shows it. */
const timelineQuestion = (id: string) => {
  const showing = shown.value

  const question =
    showing?.questions.find(candidate => candidate.id === id && candidate.status === 'open') ??
    showing?.questionsBelow?.find(below => below.question.id === id)?.question

  return showing === undefined || question === undefined || inBanner(id)
    ? undefined
    : runQuestionView(showing, question, task.value)
}

/** The last Step a failed Run failed at, which its Timeline lists near the bottom. */
const failingStep = computed(() =>
  state.value === 'failed' ? timeline.value.findLast(entry => entry.kind === 'step' && entry.status === 'failed') : undefined
)

function jumpToFailingStep() {
  const step = failingStep.value
  const row = step === undefined ? null : document.querySelector<HTMLElement>(`[data-timeline-step="${CSS.escape(step.key)}"]`)

  row?.scrollIntoView({ block: 'center' })
  row?.focus({ preventScroll: true })
}

const timelineEntries = computed(() =>
  timeline.value.map(entry => ({ entry, question: entry.kind === 'question' ? timelineQuestion(entry.questionId) : undefined }))
)

function answerTimeline(id: string, value: string) {
  const view = timelineQuestion(id)

  if (view !== undefined) void submitAnswer(view, value)
}

/** Answers from the banner's questionnaire; false when it was refused, so the questionnaire stays on it. */
async function submitAnswer(view: QuestionView, value: string) {
  if (pending.value) return false
  pending.value = true
  actionError.value = ''

  try {
    await post('answerRun', '/answer', { value, question: view.id, idempotencyKey: crypto.randomUUID() }, view.runId)
    refresh()

    return true
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : 'Answer failed.'

    return false
  } finally {
    pending.value = false
  }
}

function answer(question: string, value: string, runId = props.runId) {
  if (!value.trim()) return

  return act('Answer', async () => {
    await post('answerRun', '/answer', { value: value.trim(), question, idempotencyKey: crypto.randomUUID() }, runId)
  })
}

const duration = (milliseconds: number | undefined) =>
  milliseconds === undefined ? 'running' : milliseconds < 60_000 ? `${Math.round(milliseconds / 1_000)}s` : `${Math.round(milliseconds / 60_000)}m`

const statusColor = (status: string) => {
  switch (status) {
    case 'completed':
    case 'succeeded':
    case 'delivered':
      return 'success'
    case 'failed':
      return 'error'
    case 'canceled':
      return 'neutral'
    default:
      return 'primary'
  }
}
</script>

<template>
  <div v-if="showQuery.isPending.value" class="space-y-3" aria-busy="true" aria-label="Loading Run">
    <USkeleton class="h-32" />
    <USkeleton class="h-48" />
  </div>
  <UAlert
    v-else-if="showQuery.isError.value"
    color="error"
    variant="soft"
    icon="i-lucide-circle-alert"
    title="Run details are unavailable"
    :description="showQuery.error.value?.message"
  >
    <template #actions><UButton label="Retry" color="error" variant="outline" @click="refresh" /></template>
  </UAlert>
  <div v-else-if="shown && run && facts" class="kitman-run-frame">
    <div :class="['kitman-run-layout', { 'kitman-run-layout-stepped': openStep }]">
      <CommonMainActionRank :position="0">
        <div class="kitman-run-page">
          <header class="kitman-run-head">
            <CommonBreadcrumbs :items="crumbs" />
            <div class="kitman-run-titlerow">
              <h1 ref="runHeading" tabindex="-1"><span v-if="facts.key" class="kitman-run-key">{{ facts.key }}</span>{{ facts.title }}</h1>
              <div class="kitman-run-actions">
                <UButton
                  v-if="pauseAction"
                  label="Pause"
                  :title="pauseAction.title"
                  icon="i-lucide-pause"
                  color="neutral"
                  variant="outline"
                  :loading="pending"
                  @click="pause"
                />
                <UButton
                  v-if="primary"
                  class="kitman-run-primary"
                  :label="primary.label"
                  :icon="primaryIcon[primary.kind]"
                  :color="primary.kind === 'stop' ? 'error' : 'primary'"
                  :variant="primary.kind === 'stop' ? 'outline' : primaryVariant"
                  :loading="primaryLoading"
                  :disabled="busy && !primaryLoading"
                  :title="waitTitle(primaryLoading)"
                  @click="lead"
                />
                <TaskLoopMenu
                  v-if="nextRunTask"
                  v-model:open="nextLoopMenuOpen"
                  :workspace-id="run.workspaceId"
                  :task="nextRunTask"
                  :leave-out="run.loopId"
                  @choose="runAgain"
                >
                  <UButton
                    icon="i-lucide-arrow-right-left"
                    label="Another Loop"
                    color="neutral"
                    variant="outline"
                    :loading="anotherLoopLoading"
                    :disabled="busy && !anotherLoopLoading"
                    :title="waitTitle(anotherLoopLoading)"
                    aria-label="Hand the Task to another Loop"
                  />
                </TaskLoopMenu>
                <UButton
                  v-else-if="taskless"
                  icon="i-lucide-arrow-right-left"
                  label="Another Loop"
                  color="neutral"
                  variant="outline"
                  :disabled="busy"
                  :title="waitTitle(false)"
                  aria-label="Start another Loop"
                  @click="newRun = { loop: undefined }"
                />
                <UDropdownMenu v-if="menu.length" :items="menu" :content="{ onCloseAutoFocus: keepFocusOnStopPrompt }">
                  <UButton icon="i-lucide-ellipsis" color="neutral" variant="ghost" aria-label="More actions" />
                </UDropdownMenu>
              </div>
            </div>
            <CommonConfirmPrompt
              v-if="stopConfirmationOpen"
              class="kitman-run-stop"
              confirm-label="Stop the Run, its open Steps and its Child Runs"
              note="You can resume it later."
              size="sm"
              :loading="pending"
              @confirm="stop"
              @keep="keepRunning"
            />
            <div class="kitman-run-about">
            <ul class="kitman-run-facts" aria-label="About this Run">
              <li>
                <RunsRunStatusPill :status="status" />
                <UBadge v-if="shown.display.retried" color="neutral" variant="outline" icon="i-lucide-rotate-ccw" label="Retried" />
              </li>
              <li><UIcon name="i-lucide-clock" /><span>{{ facts.duration }}</span></li>
              <li>
                <UIcon name="i-lucide-zap" />
                <NuxtLink class="hover:underline" :to="`/loops/${encodeURIComponent(run.loopId)}`"><strong>{{ facts.loop }}</strong>&nbsp;Loop<template v-if="run.loopVersion">&nbsp;{{ run.loopVersion }}</template></NuxtLink>
              </li>
              <li v-if="facts.startedBy"><UIcon name="i-lucide-user" /><span>{{ facts.startedBy }}</span></li>
              <li v-if="run.purpose"><UIcon name="i-lucide-target" /><span>Purpose: <span class="font-mono">{{ run.purpose }}</span></span></li>
              <li v-if="run.retriedBy">
                <UIcon name="i-lucide-rotate-ccw" />
                <span>Retried by <NuxtLink class="text-link hover:underline" :to="`/runs/${run.retriedBy.runId}`">Run {{ run.retriedBy.runId }}</NuxtLink>: {{ run.retriedBy.reason }}</span>
              </li>
              <li v-if="facts.branch">
                <UIcon name="i-lucide-git-branch" />
                <span class="font-mono break-all" :title="facts.branch.name">{{ facts.branch.label }}</span>
                <UButton
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  :icon="branchCopied ? 'i-lucide-check' : 'i-lucide-copy'"
                  :aria-label="branchCopied ? 'Copied the branch name' : 'Copy the branch name'"
                  @click="copyBranch(facts.branch.name)"
                />
              </li>
              <li v-if="facts.changeRequest">
                <UIcon name="i-lucide-git-pull-request" />
                <ULink class="text-link hover:underline" :to="facts.changeRequest.url" target="_blank">{{ facts.changeRequest.title }}</ULink>
                <NuxtLink class="text-link hover:underline" :to="`/runs/${encodeURIComponent(run.id)}/review`">Review</NuxtLink>
              </li>
              <li v-if="facts.releaseWhen"><UIcon name="i-lucide-rocket" /><span>{{ facts.releaseWhen }}</span></li>
              <li v-if="facts.releaseScope"><UIcon name="i-lucide-milestone" /><span>{{ facts.releaseScope }}</span></li>
              <li v-if="facts.deliversTo"><UIcon name="i-lucide-git-merge" /><span>{{ facts.deliversTo }}</span></li>
              <li v-if="facts.baseBranch"><UIcon name="i-lucide-git-fork" /><span>{{ facts.baseBranch }}</span></li>
              <li v-for="integration in facts.integrationBranches" :key="integration.name"><UIcon name="i-lucide-git-branch-plus" /><span :title="integration.name">{{ integration.label }}</span></li>
              <li v-if="facts.inputSources"><UIcon name="i-lucide-sliders-horizontal" /><span :title="facts.inputSources.join('\n')">Input: {{ facts.inputSources.join('; ') }}</span></li>
              <li v-if="facts.startedIn"><UIcon name="i-lucide-box" /><span>{{ facts.startedIn }}</span></li>
              <li v-if="facts.isolationNotice" data-isolation-notice><UIcon name="i-lucide-shield-alert" /><span>{{ facts.isolationNotice }}</span></li>
              <li v-for="line in facts.tokens" :key="line"><UIcon name="i-lucide-coins" /><span>{{ line }}</span></li>
              <li v-if="run.parentRunId">
                <UIcon name="i-lucide-corner-left-up" />
                <NuxtLink class="text-link hover:underline" :to="`/runs/${run.parentRunId}`">Parent Run</NuxtLink>
              </li>
              <li v-if="run.startedByRunId">
                <UIcon name="i-lucide-corner-left-up" />
                <span>Started by <NuxtLink class="text-link hover:underline" :to="`/runs/${run.startedByRunId}`">Run {{ run.startedByRunId }}</NuxtLink></span>
              </li>
              <li v-if="connected && !finished"><span class="kitman-run-live-dot" aria-hidden="true" /><span>Live</span></li>
            </ul>
              <RunsRunKitman :state="state" :loop-id="run.loopId" />
            </div>
            <p v-if="shown.closures.length" class="text-sm text-muted">
              Closed as {{ shown.closures[0]?.kind }} by {{ shown.closures[0]?.closedByUserId }} · <CommonTimestamp :at="shown.closures[0]?.closedAt" /><span v-if="shown.closures[0]?.reason">: {{ shown.closures[0]?.reason }}</span>
            </p>
          </header>

          <CommonMainActionRank :position="0">
            <RunsRunBanner
              v-if="banner"
              :key="`${run.id}:${banner.kind}`"
              ref="bannerView"
              :banner="banner"
              :status="status"
              :questions="bannerQuestions"
              :submit="submitAnswer"
              @findings="tab = 'findings'"
            />
            <RunsRunBanner
              v-if="hostBanner"
              ref="hostBannerView"
              :banner="hostBanner"
              :status="{ ...status, glyph: 'question' }"
              :questions="hostQuestions"
              :submit="submitAnswer"
            />
            <RunsChangeRequestApproval
              v-if="awaited"
              :key="awaited.changeRequestId"
              :change-request-id="awaited.changeRequestId"
              :awaited-head="awaited.head"
              :workspace-id="run.workspaceId"
            />
          </CommonMainActionRank>
          <UAlert
            v-if="shown.stalledChecks"
            color="warning"
            variant="soft"
            icon="i-lucide-timer-off"
            :title="shown.stalledChecks.length === 1 ? 'A check was ended as stalled' : `Checks were ended as stalled ${shown.stalledChecks.length} times`"
          >
            <template #description>
              <ul>
                <li v-for="stall in shown.stalledChecks" :key="`${stall.step} ${stall.attempt} ${stall.stalledAt}`">{{ checkStallWords(stall) }}</li>
              </ul>
            </template>
          </UAlert>
          <UAlert
            v-if="shown.failedDeploys"
            color="error"
            variant="soft"
            icon="i-lucide-terminal"
            :title="shown.failedDeploys.length === 1 ? 'A deploy command failed' : `${shown.failedDeploys.length} deploy commands failed`"
          >
            <template #description>
              <div v-for="deploy in shown.failedDeploys" :key="deploy.id" class="mt-2 first:mt-0">
                <p class="text-xs font-medium">
                  {{ deploy.step }} · {{ deploy.status }}{{ deploy.exitCode === undefined ? '' : ` (exit code ${deploy.exitCode})` }}
                </p>
                <pre
                  v-if="deploy.outputTail"
                  class="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-all font-mono text-xs"
                  tabindex="0"
                  role="region"
                  :aria-label="`Output tail of ${deploy.step}`"
                >{{ deploy.outputTail }}</pre>
              </div>
            </template>
          </UAlert>
          <RunsRunNetworkHosts :workspace-id="run.workspaceId" :run-id="run.id" />
          <PmRatings v-if="personId" :questions="shown.questions" :user-id="personId" />
          <UAlert
            v-if="actionError"
            color="error"
            variant="soft"
            title="Action failed"
            :description="actionError"
            role="alert"
            :actions="
              blockedOffer === undefined
                ? []
                : [
                    {
                      label: 'Start anyway',
                      color: 'neutral',
                      variant: 'outline',
                      onClick: () => {
                        const blocked = blockedOffer as { action: RunActionSummary; body: JsonObject }

                        return takeOffer(blocked.action, { ...blocked.body, overrideBlockers: true })
                      }
                    }
                  ]
            "
          />

          <CommonMainActionRank :position="1">
            <CommonPageTabs v-model="tab" label="Run" :items="tabs" content>
              <template #content>
                <div class="kitman-run-tabpanel">
                <LazyRunsPlanReview
                  v-if="tab === 'plan' && planned"
                  :run-id="run.id"
                  :status="run.status"
                  :artifacts="shown.artifacts"
                  :questions="shown.questions"
                  @answered="reviewAnswered"
                />

                <section v-if="tab === 'steps'" class="kitman-run-steps" aria-label="Steps">
                  <div class="kitman-run-graphbar">
                    <p class="text-xs text-muted">
                      {{ stepsCaption }}
                    </p>
                    <CommonFilterChips
                      v-if="lines"
                      :model-value="lines"
                      label="Draw lines by"
                      :items="lineOptions"
                      @update:model-value="drawLines"
                    />
                  </div>
                  <div class="kitman-run-graph-lane">
                    <template v-if="drawsOutline && outline">
                      <RunsRunOutline
                        :nodes="outline"
                        :steps="graphSteps"
                        :run-id="run.id"
                        :now="now"
                        :scope="{ workspaceId: run.workspaceId, teamId: run.teamId }"
                        label="The Run’s outline"
                        @select="selectStep"
                      />
                      <RunsRunGraph
                        v-if="offers.length > 0"
                        :run-id="run.id"
                        :graph="noSteps"
                        :now="now"
                        :offers="offers"
                        :pending="pending"
                        @offer="take"
                      />
                    </template>
                    <RunsRunGraph
                      v-else
                      :run-id="run.id"
                      :graph="shown.graph"
                      :lines="lines"
                      :now="now"
                      :end="runGraphEnd(state)"
                      :offers="offers"
                      :pending="pending"
                      @select="selectStep"
                      @offer="take"
                    />
                  </div>
                </section>

                <section v-if="tab === 'live' && live" class="kitman-record-section kitman-run-live" aria-labelledby="run-live-heading">
                  <div class="kitman-run-live-head">
                    <UIcon name="i-lucide-bot" class="size-5 shrink-0 text-muted" aria-hidden="true" />
                    <div class="min-w-0">
                      <h2 id="run-live-heading" class="font-semibold text-highlighted">
                        {{ live.node.name }}<span v-if="live.node.agent"> · {{ live.node.agent.id }}</span>
                      </h2>
                      <p class="text-xs text-muted">
                        {{ [live.node.agent?.harness, live.node.agent?.runner?.name, `attempt ${live.attempt.attempt}`, live.running ? 'live' : 'ended'].filter(Boolean).join(' · ') }}
                      </p>
                    </div>
                  </div>
                  <RunsRunTranscript
                    :run-id="run.id"
                    :step-attempt-id="live.attempt.id"
                    :step-name="live.node.name"
                    :agent-id="live.node.agent?.id"
                    :workspace-id="run.workspaceId"
                    :team-id="run.teamId"
                    :live="live.running"
                  />
                  <RunsRunSteerBox
                    v-if="live.running"
                    :run-id="run.id"
                    :step-attempt-id="live.attempt.id"
                    :step-name="live.node.name"
                    :agent-id="live.node.agent?.id"
                    :steers="shown.steers"
                    @sent="refresh"
                  />
                  <p v-else class="text-sm text-muted">The agent is not working right now. The Transcript is kept with the Run.</p>
                </section>

                <section v-if="tab === 'evidence'" class="kitman-record-section" aria-labelledby="run-evidence-heading">
                  <h2 id="run-evidence-heading" class="text-base font-semibold text-highlighted">Evidence</h2>
                  <p class="mt-1 text-sm text-muted">
                    What a Runner ran for this Run's verify Steps, bound to the git tree it ran at. Step Outputs are the agent's claims.
                  </p>
                  <div v-for="group in evidence" :key="`${group.step}:${group.tree}`" class="mt-4">
                    <div class="flex flex-wrap items-center gap-2">
                      <h3 class="font-medium text-highlighted">{{ group.step }}</h3>
                      <UBadge :color="group.passed ? 'success' : 'error'" variant="subtle" :label="group.passed ? 'passed' : 'failed'" />
                      <UBadge v-if="group.neverRan > 0" color="warning" variant="subtle" :label="neverRanLabel(group.neverRan)" />
                    </div>
                    <p class="mt-1 break-all font-mono text-xs text-muted">tree {{ group.tree }} · revision {{ group.revision }}</p>
                    <ul class="mt-2 space-y-2 text-sm">
                      <li v-for="check in group.checks" :key="check.id">
                        <div class="flex flex-wrap items-center gap-2">
                          <UBadge :color="statusColor(check.status === 'passed' ? 'succeeded' : 'failed')" variant="subtle" size="sm" :label="check.status" />
                          <UBadge v-if="check.preExisting" color="neutral" variant="outline" size="sm" label="pre-existing" />
                          <span class="text-highlighted">{{ check.name }}</span>
                          <code class="text-xs text-muted">{{ check.command }}</code>
                          <span class="text-xs text-muted">{{ duration(check.durationMs) }}</span>
                          <UBadge
                            v-if="testsNeverRan(check).length > 0"
                            color="warning"
                            variant="subtle"
                            size="sm"
                            :label="neverRanLabel(testsNeverRan(check).length)"
                          />
                        </div>
                        <div v-if="check.failedTests" class="mt-1">
                          <p class="text-xs text-muted">Failed tests</p>
                          <ul class="mt-1 space-y-1 break-all font-mono text-xs">
                            <li v-for="test in check.failedTests" :key="test">{{ test }}</li>
                          </ul>
                        </div>
                        <details v-if="testsNeverRan(check).length > 0" class="mt-1">
                          <summary class="cursor-pointer text-xs text-muted">Not verified: skipped, so passing says nothing about them</summary>
                          <ul class="mt-1 space-y-1 break-all font-mono text-xs">
                            <li v-for="test in testsNeverRan(check)" :key="test">{{ test }}</li>
                          </ul>
                        </details>
                        <details v-if="check.outputTail" class="mt-1">
                          <summary class="cursor-pointer text-xs text-muted">Output tail</summary>
                          <pre class="mt-1 max-h-64 overflow-auto whitespace-pre-wrap text-xs">{{ check.outputTail }}</pre>
                        </details>
                      </li>
                    </ul>
                  </div>
                  <p v-if="evidence.length === 0" class="mt-3 text-sm text-muted">No evidence yet: this Run has not verified a revision.</p>
                </section>

                <RunsRunEvidenceFiles
                  v-if="tab === 'evidence'"
                  :run-id="run.id"
                  :workspace-id="run.workspaceId"
                  :team-id="run.teamId"
                  :checks="shown?.evidence ?? []"
                />

                <section v-if="tab === 'files' && changeRequestId" class="kitman-record-section" aria-labelledby="run-changes-heading">
                  <h2 id="run-changes-heading" class="text-base font-semibold text-highlighted">Code changes</h2>
                  <p class="mt-1 mb-3 text-sm text-muted">The diff of this Run’s ChangeRequest, as its forge reports it.</p>
                  <RunsChangeRequestDiff :change-request-id="changeRequestId" />
                </section>

                <RunsRunFiles v-if="tab === 'files'" :run-id="run.id" :workspace-id="run.workspaceId" :team-id="run.teamId" />

                <section v-if="tab === 'findings'" class="kitman-record-section" aria-label="Findings">
                  <ul v-if="findings.length" class="kitman-run-findings">
                    <li v-for="finding in findings" :key="finding.key">
                      <UBadge :color="finding.outOfScope ? 'neutral' : severityColor[finding.severity]" variant="subtle" :label="finding.outOfScope ? `${finding.severity}, out of scope` : finding.severity" />
                      <span class="text-highlighted">{{ finding.detail }}</span>
                      <span class="kitman-run-finding-where"><code>{{ finding.where }}</code><span v-if="finding.seats.length">{{ finding.seats.join(', ') }}</span></span>
                    </li>
                  </ul>
                  <p v-else class="text-sm text-muted">{{ finished ? 'No findings.' : 'No findings yet.' }}</p>
                </section>

                <template v-if="tab === 'intent'">
                  <div v-if="run.alignment" class="kitman-record-section text-sm" role="status">
                    <p class="flex flex-wrap items-center gap-2">
                      <UBadge :color="alignmentColor[run.alignment.verdict]" variant="subtle" :label="alignmentLabel[run.alignment.verdict]" />
                      <span class="text-muted">judged against Intent v{{ run.alignment.intentVersion }} · <CommonTimestamp :at="run.alignment.judgedAt" /></span>
                    </p>
                    <ul v-if="run.alignment.reasons.length" class="mt-1 list-disc pl-5 text-highlighted" aria-label="Alignment reasons">
                      <li v-for="reason in run.alignment.reasons" :key="reason">{{ reason }}</li>
                    </ul>
                  </div>
                  <RunsRunIntentPanel :run-id="run.id" :amendable="['pending', 'running', 'blocked'].includes(run.status) && shown.closures.length === 0" />
                  <RunsRunDriftPanel :run-id="run.id" />
                </template>

                <section v-if="tab === 'timeline'" class="kitman-record-section" aria-labelledby="run-timeline-heading">
                  <div class="flex items-center justify-between gap-3">
                    <h2 id="run-timeline-heading" class="text-base font-semibold text-highlighted">Timeline</h2>
                    <div class="flex flex-wrap items-center gap-2">
                      <UButton
                        v-if="failingStep"
                        icon="i-lucide-arrow-down"
                        label="Jump to the failing step"
                        color="error"
                        variant="outline"
                        size="sm"
                        @click="jumpToFailingStep"
                      />
                      <UButton icon="i-lucide-refresh-cw" label="Refresh" color="neutral" variant="ghost" size="sm" @click="refresh" />
                    </div>
                  </div>
                  <RunsRunSteerBox v-if="steerable" class="mt-4" :run-id="run.id" :steers="shown.steers" @sent="refresh" />
                  <ol class="kitman-resource-ledger mt-4">
                    <li
                      v-for="{ entry, question } in timelineEntries"
                      :id="entry.kind === 'artifact' ? `artifact-${entry.key}` : undefined"
                      :key="`${entry.kind}:${entry.key}`"
                      :data-timeline-step="entry.kind === 'step' ? entry.key : undefined"
                      :tabindex="entry === failingStep ? -1 : undefined"
                      class="kitman-resource-row"
                    >
                      <div class="kitman-resource-copy">
                        <p class="kitman-resource-kicker">{{ entry.kind }} · <CommonTimestamp :at="entry.at" /></p>
                        <template v-if="entry.kind === 'step'">
                          <h3 class="kitman-resource-title">{{ entry.name }}</h3>
                          <p class="kitman-resource-description">{{ duration(entry.durationMs) }} · {{ entry.attempts }} attempt{{ entry.attempts === 1 ? '' : 's' }}</p>
                          <p v-if="entry.fallback" class="kitman-resource-description wrap-anywhere">{{ entry.fallback }}</p>
                          <dl v-if="entry.claims.length" class="mt-2 space-y-1 text-sm">
                            <div v-for="claim in entry.claims" :key="claim.field" class="flex flex-wrap gap-2">
                              <UBadge color="warning" variant="subtle" size="sm" label="Claim" />
                              <dt class="text-muted">{{ claim.field }}</dt>
                              <dd class="break-all text-highlighted">{{ claim.value }}</dd>
                            </div>
                          </dl>
                        </template>
                        <template v-else-if="entry.kind === 'question'">
                          <h3 class="kitman-resource-title">{{ entry.name }} asks</h3>
                          <p v-if="entry.pm && !question?.pmHandedToPerson" data-question-pm-decision class="kitman-resource-description">{{ entry.pm }}</p>
                          <QuestionsQuestionForm
                            v-if="question"
                            :view="question"
                            :pending="pending"
                            class="mt-2"
                            @answer="value => answerTimeline(entry.questionId, value)"
                          />
                          <template v-else>
                            <QuestionsPromptMarkdown :text="entry.prompt" class="kitman-resource-description" />
                            <p v-if="!entry.open" class="kitman-resource-description">{{ entry.answer === undefined ? 'Closed without an answer' : `Answered: ${entry.answer}` }}</p>
                            <UButton
                              v-else
                              label="Answer it above"
                              icon="i-lucide-arrow-up"
                              size="sm"
                              color="neutral"
                              variant="outline"
                              class="mt-2"
                              @click="focusBannerAnswer(entry.questionId)"
                            />
                            <p v-if="entry.notApplied" data-question-not-applied class="text-sm text-warning wrap-anywhere">Not applied: {{ entry.notApplied }}</p>
                          </template>
                        </template>
                        <template v-else-if="entry.kind === 'child'">
                          <h3 class="kitman-resource-title">Child Run {{ entry.name }}</h3>
                          <NuxtLink class="text-sm text-link hover:underline" :to="`/runs/${entry.runId}`">{{ entry.runId }}</NuxtLink>
                        </template>
                        <template v-else-if="entry.kind === 'artifact'">
                          <h3 class="kitman-resource-title">{{ entry.title }}</h3>
                          <details class="mt-1 text-sm"><summary class="cursor-pointer text-muted">{{ entry.artifactKind }}</summary><MarkdownText :text="entry.text" class="mt-2 text-highlighted" /></details>
                        </template>
                        <template v-else-if="entry.kind === 'steer'">
                          <h3 class="kitman-resource-title">{{ entry.text }}</h3>
                          <p class="kitman-resource-description">
                            {{ entry.step === undefined ? 'Steer, waiting for the next agent Step' : `Steer for ${entry.step}` }}<template v-if="entry.sender"> · from {{ actorWords(entry.sender, nameOf) }}</template>
                          </p>
                        </template>
                        <h3 v-else-if="entry.kind === 'activity'" class="kitman-resource-title">{{ entry.name }}</h3>
                        <template v-else>
                          <h3 class="kitman-resource-title">{{ entry.type }}</h3>
                          <p v-if="entry.actor" class="kitman-resource-description">by {{ actorWords(entry.actor, nameOf) }}</p>
                        </template>
                      </div>
                      <UBadge v-if="'status' in entry" :color="statusColor(entry.status)" variant="subtle" :label="entry.status" />
                    </li>
                    <li v-if="timeline.length === 0" class="py-4 text-sm text-muted">Nothing has happened in this Run yet.</li>
                  </ol>
                </section>
                </div>
              </template>
            </CommonPageTabs>
          </CommonMainActionRank>

          <RunsRunCloseModal v-model:open="closeOpen" :run-id="run.id" @closed="refresh" />
          <TaskLaunchDialog
            v-if="nextRun.ask.value"
            v-model:open="nextRunAsking"
            :workspace-id="run.workspaceId"
            :ask="nextRun.ask.value"
            :send="nextRun.finish"
          />
          <LazyRunsNewRunDialog
            v-if="newRun"
            :open="true"
            :workspace-id="run.workspaceId"
            :team-id="run.teamId"
            :loop="newRun.loop"
            @update:open="newRun = undefined"
          />
        </div>
      </CommonMainActionRank>
      <CommonMainActionRank :position="1">
        <RunsRunStepView
          v-if="openStep"
          :run-id="openStep.runId"
          :node-id="openStep.nodeId"
          :now="now"
          :retryable="stepRetryable"
          :pending="pending"
          :retry-error="stepRetryError"
          :opened="openedAt"
          @close="closeStep"
          @retry="retryStep"
          @answer="(question, value) => answer(question, value, openStep?.runId)"
        />
      </CommonMainActionRank>
    </div>
  </div>
</template>
