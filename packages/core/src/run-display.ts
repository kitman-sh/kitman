import * as Predicate from 'effect/Predicate'
import type { Question, Run, RunDisplay, RunDisplayState, RunQueuePlace, RunShow, RunWaiting } from './loop'
import { queueWords } from './run-queue'
import { unconfirmedStepOf } from './unconfirmed-clock'
import { isReleaseRun, releaseShortfall } from './release-outcome'

/** What says whether a Run is held up by Runner slots alone. */
export type SlotWait = {
  readonly waiting: readonly RunWaiting[]
  /** A Runner holds a live lease on the Run's work, or a Step of it runs. */
  readonly working?: boolean
  /** The places in the queue of its Child Runs that wait for nothing but a Runner slot, by Child Run. */
  readonly queuedChildren?: ReadonlyMap<string, readonly RunQueuePlace[]>
}

export type RunDisplayInput = SlotWait &
  Pick<RunShow, 'run' | 'steps' | 'children' | 'waiting'> & {
    readonly questions: readonly Question[]
    /** A Runner claimed the Run's program, and that claim was not released, lost, stopped or failed with work left to do. */
    readonly claimed: boolean
    /** An eligible Runner is online for the Run's Team, or for no Team. */
    readonly runnerOnline: boolean
    /** The `verify` Steps whose verification failed. */
    readonly failedChecks: readonly string[]
    /** The judge Steps among `steps` whose latest attempt never ran its agent, so did none of the Run's work. */
    readonly unstartedJudges?: readonly string[]
    /** The background Classifier Steps among `steps`; their failure resolves to `unknown` rather than leaving the Run partial. */
    readonly classifierSteps?: readonly string[]
    /** Open Questions of unsettled Runs below it, reached through unsettled Runs, oldest first. */
    readonly questionsBelow?: readonly {
      readonly name: string
      readonly question: Pick<Question, 'id' | 'runId' | 'prompt' | 'networkHost'>
    }[]
  }

export const runDisplayLabels: Record<RunDisplayState, string> = {
  queued: 'Queued',
  running: 'Running',
  paused: 'Paused',
  needs_you: 'Needs you',
  blocked: 'Blocked',
  failed: 'Failed',
  stopped: 'Stopped',
  succeeded: 'Succeeded',
  partial: 'Partial'
}

const unsettled: readonly Run['status'][] = ['pending', 'running', 'blocked']

const going: readonly RunShow['steps'][number]['status'][] = ['pending', 'running', 'waiting', 'blocked']

const isQueued = (entry: RunWaiting) => entry.kind === 'queue'

/** What a Run waits on while its work waits for a Runner slot: the place, and the Step or check that waits in it. */
const slotWaits: readonly RunWaiting['kind'][] = ['queue', 'step', 'verification']

/** Where a Run waits for a Runner slot: the places of its own work, and of the queued Child Runs it waits on. */
export const slotPlaces = ({ waiting, queuedChildren }: SlotWait) =>
  waiting.flatMap(entry => {
    if (entry.kind === 'queue') return [entry]

    return entry.kind === 'child' ? (queuedChildren?.get(entry.runId) ?? []) : []
  })

/** Whether a Run waits for nothing but a Runner slot, for its own work or that of every Child Run it waits on. */
export const waitsOnlyForSlot = (wait: SlotWait) =>
  wait.working !== true &&
  slotPlaces(wait).length > 0 &&
  wait.waiting.every(entry =>
    entry.kind === 'child' ? wait.queuedChildren?.has(entry.runId) === true : slotWaits.includes(entry.kind)
  )

/** Whether a Run waits on Child Runs and nothing of its own or theirs moves until a Runner slot is free. */
const waitsOnQueuedChildren = (input: RunDisplayInput) =>
  input.waiting.some(entry => entry.kind === 'child') &&
  !input.steps.some(step => step.status === 'running') &&
  waitsOnlyForSlot(input)

const isTurn = (entry: RunWaiting) => entry.kind === 'claim'

/** A resource the Run waits its turn for, and who holds it. */
export const turnWords = (entry: Extract<RunWaiting, { readonly kind: 'claim' }>) =>
  entry.heldBy !== undefined
    ? `Waiting for its turn on ${entry.resource}, held by ${entry.heldBy.name ?? entry.heldBy.actorId} since ${entry.heldBy.since}: ${entry.heldBy.reason}`
    : `Waiting for its turn on ${entry.resource}, held by ${entry.holder === undefined ? 'a Run of a private Team' : `Run ${entry.holder.runId} of ${entry.holder.loopId}`}`

/**
 * The branch behind its base that holds the Run up, or the Step a forge that did not answer holds up and when it asks
 * again; undefined for a wait on anything else.
 */
export const forgeWaitWords = (entry: RunWaiting) => {
  if (entry.kind === 'clock' && entry.behind !== undefined) {
    const { branch, base, runId, reason } = entry.behind
    const how = runId === undefined ? '' : `, in Run ${runId}`

    return `Waiting until Kitman takes ${base} into ${branch}${reason === undefined ? how : `: ${reason}`}`
  }

  const step = entry.kind === 'clock' ? unconfirmedStepOf(entry.name) : undefined

  return entry.kind === 'clock' && step !== undefined
    ? `The forge did not answer ${step}, asking again at ${entry.firesAt}`
    : undefined
}

const onForge = ({ waiting }: RunDisplayInput) => waiting.map(forgeWaitWords).find(words => words !== undefined)

const inTurn = ({ waiting }: RunDisplayInput) => {
  const [first] = waiting.flatMap(entry => (entry.kind === 'claim' ? [entry] : []))

  return first === undefined ? undefined : turnWords(first)
}

const inSteps = ({ steps, waiting }: RunDisplayInput) => {
  const names = new Set([
    ...waiting
      .filter(entry => !isQueued(entry) && !isTurn(entry) && forgeWaitWords(entry) === undefined)
      .map(entry => entry.name),
    ...steps.filter(step => going.includes(step.status)).map(step => step.name)
  ])

  return names.size === 0 ? undefined : `In ${[...names].join(', ')}`
}

/** Where the Run's work stands in the queue: work no online Runner can run, else on quota, else the first in the claim order. */
const firstPlace = (places: readonly RunQueuePlace[]) =>
  places.toSorted(
    (a, b) =>
      Number(a.unrunnable === undefined) - Number(b.unrunnable === undefined) ||
      Number(a.quotaUntil === undefined) - Number(b.quotaUntil === undefined) ||
      a.position - b.position
  )[0]

export const firstSlotPlace = (wait: SlotWait) => firstPlace(slotPlaces(wait))

const wordsOf = (place: RunQueuePlace | undefined) => (place === undefined ? undefined : queueWords(place))

const inQueue = (input: RunDisplayInput) => wordsOf(firstSlotPlace(input))

const onQuota = (input: RunDisplayInput) =>
  wordsOf(firstPlace(slotPlaces(input).filter(place => place.quotaUntil !== undefined)))

const summaryOf = (...parts: readonly (string | undefined)[]) => {
  const present = parts.filter(part => part !== undefined)

  return present.length === 0 ? undefined : present.join('; ')
}

/** What a Run's output says it left open: any Loop's `unsettled` list. `displayFacts` in run-list.ts reads the same. */
export const reportedUnsettled = (output: Run['output']): readonly string[] | undefined => {
  const items = Predicate.hasProperty(output, 'unsettled') ? output.unsettled : undefined

  return Array.isArray(items) ? items.filter(Predicate.isString) : undefined
}

/** What a Run and the Child Runs below it report left open. */
export const unsettledItems = ({ run, children }: Pick<RunDisplayInput, 'run' | 'children'>) => [
  ...(reportedUnsettled(run.output) ?? []),
  ...children.flatMap(child => (child.unsettled ?? []).map(item => `${child.name}: ${item}`))
]

const summaryLimit = 120

/** A display summary for a list row: one line, cut short. */
export const listedSummary = (summary: string) => {
  const line = summary.replace(/\s+/g, ' ').trim()

  return line.length <= summaryLimit ? line : `${Array.from(line).slice(0, summaryLimit).join('').trimEnd()}…`
}

/** A Step that started once its Run settled, such as a completed Run's judge, did none of the Run's work. */
const startedAfterSettled = (run: Run, step: RunDisplayInput['steps'][number]) =>
  run.completedAt !== undefined && Date.parse(step.startedAt) >= Date.parse(run.completedAt)

/** Why a completed Release or Release Set published no tag, as its Output says, such as `gate_failed` with its gate's reason. */
const releaseShortfallOf = (run: Run) => (isReleaseRun(run) ? releaseShortfall(run.output) : undefined)

/** The Run's Steps but those that started once it settled, which did none of its work. */
export const stepsOfWork = ({ run, steps }: Pick<RunDisplayInput, 'run' | 'steps'>) =>
  steps.filter(step => !startedAfterSettled(run, step))

/** What a completed Run left open, which makes it partial. */
export const missingParts = (input: RunDisplayInput) => {
  const { run, children, failedChecks, unstartedJudges = [], classifierSteps = [] } = input
  const shortfall = releaseShortfallOf(run)

  return [
    ...(shortfall === undefined ? [] : [shortfall.summary]),
    ...unsettledItems({ run, children }),
    ...children.filter(child => child.status !== 'completed').map(child => `${child.name} ${child.status}`),
    ...stepsOfWork(input)
      .filter(
        step => step.status === 'failed' && !unstartedJudges.includes(step.name) && !classifierSteps.includes(step.name)
      )
      .map(step => `${step.name} failed`),
    ...failedChecks.map(check => `${check} failed`)
  ]
}

/** Whether the Run waits for the answer. An agent that asked for a host works on. `displayFacts` in run-list.ts reads the same. */
export const holdsRun = ({ networkHost }: Pick<Question, 'networkHost'>) => networkHost === undefined

/** The one display state every surface shows for a Run (ADR-0072). */
export const runDisplay = (shown: RunDisplayInput): RunDisplay => {
  const { run } = shown
  const input = { ...shown, steps: stepsOfWork(shown) }

  const display = (state: RunDisplayState, summary?: string): RunDisplay => ({
    state,
    retried: run.retriedBy !== undefined || input.steps.some(step => step.attempts.length > 1),
    ...(summary === undefined ? undefined : { summary })
  })

  if (unsettled.includes(run.status)) {
    if (run.pausedAt !== undefined) return display('paused', summaryOf('Paused', inSteps(input)))

    const asked = input.questions.find(question => question.status === 'open' && holdsRun(question))

    if (asked !== undefined) return display('needs_you', asked.prompt)

    const below = input.questionsBelow?.find(({ question }) => holdsRun(question))

    if (below !== undefined)
      return {
        ...display('needs_you', `${below.name} asks: ${below.question.prompt}`),
        childQuestion: {
          runId: below.question.runId,
          name: below.name,
          questionId: below.question.id,
          prompt: below.question.prompt
        }
      }

    if (!input.runnerOnline) return display('blocked', summaryOf('No eligible Runner is online', onQuota(input)))
  }

  switch (run.status) {
    case 'pending':
      return display('queued', summaryOf(inTurn(input), onForge(input), inQueue(input), inSteps(input)))
    case 'running':
      return !input.claimed || waitsOnQueuedChildren(input)
        ? display('queued', summaryOf(inTurn(input), onForge(input), inQueue(input), inSteps(input)))
        : display('running', summaryOf(inTurn(input), onForge(input), inSteps(input), inQueue(input)))

    case 'blocked':
      return display('running', summaryOf(inTurn(input), onForge(input), inSteps(input), inQueue(input)))
    case 'failed':
    case 'expired':
      return display('failed', run.failureSummary)
    case 'canceled':
      return display('stopped', inSteps(input))
    case 'completed': {
      const shortfall = releaseShortfallOf(run)

      if (shortfall?.kind === 'failed') return display('failed', shortfall.summary)

      const missing = missingParts(input)

      return missing.length === 0 ? display('succeeded') : display('partial', missing.join('; '))
    }
  }
}
