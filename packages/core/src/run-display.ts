import * as Predicate from 'effect/Predicate'
import type { Question, Run, RunDisplay, RunDisplayState, RunShow, RunWaiting } from './loop'
import { queueWords } from './run-queue'
import { isReleaseRun, releaseShortfall } from './release-outcome'

export type RunDisplayInput = Pick<RunShow, 'run' | 'steps' | 'children' | 'waiting'> & {
  readonly questions: readonly Question[]
  /** A Runner has leased one of the Run's orchestration Work Units. */
  readonly claimed: boolean
  /** An eligible Runner is online for the Run's Team, or for no Team. */
  readonly runnerOnline: boolean
  /** The `verify` Steps whose verification failed. */
  readonly failedChecks: readonly string[]
  /** The judge Steps among `steps` whose latest attempt never ran its agent, so did none of the Run's work. */
  readonly unstartedJudges?: readonly string[]
  /** Open Questions of unsettled Runs below it, reached through unsettled Runs, oldest first. */
  readonly questionsBelow?: readonly {
    readonly name: string
    readonly question: Pick<Question, 'id' | 'runId' | 'prompt'>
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

const isTurn = (entry: RunWaiting) => entry.kind === 'claim'

/** A resource the Run waits its turn for, and who holds it. */
export const turnWords = (entry: Extract<RunWaiting, { readonly kind: 'claim' }>) =>
  entry.heldBy !== undefined
    ? `Waiting for its turn on ${entry.resource}, held by ${entry.heldBy.name ?? entry.heldBy.actorId} since ${entry.heldBy.since}: ${entry.heldBy.reason}`
    : `Waiting for its turn on ${entry.resource}, held by ${entry.holder === undefined ? 'a Run of a private Team' : `Run ${entry.holder.runId} of ${entry.holder.loopId}`}`

const inTurn = ({ waiting }: RunDisplayInput) => {
  const [first] = waiting.flatMap(entry => (entry.kind === 'claim' ? [entry] : []))

  return first === undefined ? undefined : turnWords(first)
}

const inSteps = ({ steps, waiting }: RunDisplayInput) => {
  const names = new Set([
    ...waiting.filter(entry => !isQueued(entry) && !isTurn(entry)).map(entry => entry.name),
    ...steps.filter(step => going.includes(step.status)).map(step => step.name)
  ])

  return names.size === 0 ? undefined : `In ${[...names].join(', ')}`
}

/** Where the Run's work stands in the queue: work no online Runner can run, else on quota, else the first in the claim order. */
const inQueue = ({ waiting }: Pick<RunDisplayInput, 'waiting'>) => {
  const places = waiting.flatMap(entry => (entry.kind === 'queue' ? [entry] : []))

  const first = places.toSorted(
    (a, b) =>
      Number(a.unrunnable === undefined) - Number(b.unrunnable === undefined) ||
      Number(a.quotaUntil === undefined) - Number(b.quotaUntil === undefined) ||
      a.position - b.position
  )[0]

  return first === undefined ? undefined : queueWords(first)
}

const onQuota = ({ waiting }: RunDisplayInput) =>
  inQueue({ waiting: waiting.filter(entry => entry.kind === 'queue' && entry.quotaUntil !== undefined) })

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

const missingParts = ({ run, steps, children, failedChecks, unstartedJudges = [] }: RunDisplayInput) => [
  ...unsettledItems({ run, children }),
  ...children.filter(child => child.status !== 'completed').map(child => `${child.name} ${child.status}`),
  ...steps
    .filter(step => step.status === 'failed' && !unstartedJudges.includes(step.name))
    .map(step => `${step.name} failed`),
  ...failedChecks.map(check => `${check} failed`)
]

/** The one display state every surface shows for a Run (ADR-0072). */
export const runDisplay = (shown: RunDisplayInput): RunDisplay => {
  const { run } = shown
  const input = { ...shown, steps: shown.steps.filter(step => !startedAfterSettled(run, step)) }

  const display = (state: RunDisplayState, summary?: string): RunDisplay => ({
    state,
    retried: run.retriedBy !== undefined || input.steps.some(step => step.attempts.length > 1),
    ...(summary === undefined ? undefined : { summary })
  })

  if (unsettled.includes(run.status)) {
    if (run.pausedAt !== undefined) return display('paused', summaryOf('Paused', inSteps(input)))

    const asked = input.questions.find(question => question.status === 'open')

    if (asked !== undefined) return display('needs_you', asked.prompt)

    const [below] = input.questionsBelow ?? []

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
      return display('queued', summaryOf(inTurn(input), inQueue(input), inSteps(input)))
    case 'running':
      return display(
        input.claimed ? 'running' : 'queued',
        input.claimed
          ? summaryOf(inTurn(input), inSteps(input), inQueue(input))
          : summaryOf(inTurn(input), inQueue(input), inSteps(input))
      )
    case 'blocked':
      return display('running', summaryOf(inTurn(input), inSteps(input), inQueue(input)))
    case 'failed':
    case 'expired':
      return display('failed', run.failureSummary)
    case 'canceled':
      return display('stopped', inSteps(input))
    case 'completed': {
      const shortfall = releaseShortfallOf(run)

      if (shortfall?.kind === 'failed') return display('failed', shortfall.summary)

      const missing = [...(shortfall === undefined ? [] : [shortfall.summary]), ...missingParts(input)]

      return missing.length === 0 ? display('succeeded') : display('partial', missing.join('; '))
    }
  }
}
