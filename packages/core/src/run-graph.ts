import type { Question, Run, RunDisplayState, RunGraph, RunGraphNode, StepAttempt, StepFallback } from './loop'
import type { RunnerExecutionBackend } from './execution-backend'
import type { LoopOutline } from './loop-outline'
import { runOutlineInTurns, type ReturnedRun, type SettledFirst } from './run-outline'
import type { RunPhase } from './run-phases'
import { runSteps } from './run-steps'
import { runGraphLayout, runTickets, type RunVisit } from './run-tickets'
import { inOneGo, type Turns } from './turns'

type Reached = {
  readonly id: string
  readonly name: string
  /** When the journal recorded its launch. */
  readonly startedAt: string
  /** When the journal recorded its deferred resolved, and whether with success. */
  readonly resolved?: { readonly at: string; readonly ok: boolean }
  /** When a `first` it lost stopped it. */
  readonly stoppedAt?: string
}

type ReachedVerification = {
  readonly id: string
  readonly attempt: number
  readonly status: 'waiting' | 'completed' | 'failed' | 'canceled'
  readonly leased: boolean
  readonly failureSummary?: string
  /** What its checks, measure or command ran in. */
  readonly ranIn?: RunnerExecutionBackend
}

/** What the journal and its records say of one Step a Run reached. */
export type RunGraphStep =
  | (Reached & {
      readonly kind: 'agent'
      readonly attempts: readonly {
        readonly id: string
        readonly attempt: number
        readonly status: StepAttempt['status']
        /** A Runner holds it. */
        readonly leased: boolean
        readonly failureSummary?: string
      }[]
      readonly agent?: RunGraphNode['agent']
      /** The role its Loop runs it as. */
      readonly role?: string
      /** How many files the Run's change touches since its latest attempt that changed any. */
      readonly filesChanged?: number
      readonly fallback?: StepFallback | undefined
    })
  | (Reached & {
      readonly kind: 'check'
      readonly verification?: ReachedVerification
      /** Every check passed or already failed on the baseline. */
      readonly passed?: boolean
      /** How many of its checks passed, once they ran. */
      readonly checks?: { readonly passed: number; readonly total: number }
    })
  | (Reached & { readonly kind: 'question'; readonly question?: Question['status'] })
  | (Reached & {
      readonly kind: 'child'
      readonly child?: RunGraphNode['child']
      /** The id of the Loop it runs. */
      readonly loop?: string
      /** The Child Run waits for nothing but a Runner slot. */
      readonly waitsOnlyForSlot?: boolean
    })
  | (Reached & { readonly kind: 'wait' })
  | {
      readonly kind: 'activity'
      readonly id: string
      readonly name: string
      readonly recordedAt: string
      readonly ok: boolean
      /** The Step its launch started, which ends when its deferred resolves; absent when the Activity is all of it. */
      readonly launched?: Pick<Reached, 'resolved' | 'stoppedAt'> & {
        readonly verification?: ReachedVerification
        /** A command whose Runner stopped while it ran. */
        readonly interrupted?: boolean
      }
      /** How the defined Step's visit it records ended. */
      readonly outcome?: string
    }

const settled: readonly Run['status'][] = ['completed', 'failed', 'expired', 'canceled']

const attemptState = (status: StepAttempt['status'], leased: boolean): RunDisplayState => {
  switch (status) {
    case 'pending':
      return 'queued'
    case 'waiting':
      return leased ? 'running' : 'queued'
    case 'running':
    case 'blocked':
      return 'running'
    case 'completed':
      return 'succeeded'
    case 'failed':
      return 'failed'
    case 'canceled':
      return 'stopped'
  }
}

const questionState = (status: Question['status']): RunDisplayState => {
  switch (status) {
    case 'open':
      return 'needs_you'
    case 'answered':
    case 'resume_requested':
    case 'resumed':
      return 'succeeded'
    case 'resume_failed':
    case 'expired':
      return 'failed'
    case 'no_longer_needed':
      return 'stopped'
  }
}

const verificationState = (verification: ReachedVerification, passed?: boolean): RunDisplayState => {
  switch (verification.status) {
    case 'waiting':
      return verification.leased ? 'running' : 'queued'
    case 'completed':
      return passed === false ? 'failed' : 'succeeded'
    case 'failed':
      return 'failed'
    case 'canceled':
      return 'stopped'
  }
}

const childState = ({ child, waitsOnlyForSlot }: Extract<RunGraphStep, { kind: 'child' }>) =>
  child?.display.state === 'running' && waitsOnlyForSlot === true ? 'queued' : child?.display.state

/** A launch that settles itself resolves before it is recorded. */
const endOf = (startedAt: string, at: string | undefined) =>
  at === undefined ? undefined : { endedAt: Date.parse(at) < Date.parse(startedAt) ? startedAt : at }

const waitingState = (run: Pick<Run, 'status'>): RunDisplayState =>
  settled.includes(run.status) ? 'stopped' : 'running'

/** How a Step's deferred, or the `first` that stopped it before that resolved, says it ended. */
const endedBy = ({ resolved, stoppedAt }: Pick<Reached, 'resolved' | 'stoppedAt'>) => {
  if (stoppedAt !== undefined && (resolved === undefined || Date.parse(resolved.at) > Date.parse(stoppedAt)))
    return { at: stoppedAt, state: 'stopped' } as const

  return resolved === undefined
    ? undefined
    : ({ at: resolved.at, state: resolved.ok ? 'succeeded' : 'failed' } as const)
}

const failed = (step: RunGraphStep) => endedBy(step.kind === 'activity' ? launchOf(step) : step)?.state === 'failed'

const launchOf = ({
  launched,
  recordedAt,
  ok
}: Extract<RunGraphStep, { kind: 'activity' }>): NonNullable<typeof launched> =>
  launched ?? { resolved: { at: recordedAt, ok } }

const sandboxOf = (verification: ReachedVerification | undefined) =>
  verification?.ranIn === undefined ? undefined : { sandbox: verification.ranIn }

/** What a Step ran in, whether an agent or the repository's own code. */
export const sandboxOfNode = (node: Pick<RunGraphNode, 'agent' | 'sandbox'>) => node.agent?.sandbox ?? node.sandbox

const nodeOf = (run: Pick<Run, 'status'>, step: RunGraphStep): RunGraphNode => {
  if (step.kind === 'activity') {
    const launched = launchOf(step)
    const ended = endedBy(launched)

    return {
      id: step.id,
      name: step.name,
      kind: step.kind,
      status:
        launched.interrupted === true
          ? 'stopped'
          : (ended?.state ??
            (launched.verification === undefined ? waitingState(run) : verificationState(launched.verification))),
      startedAt: step.recordedAt,
      ...endOf(step.recordedAt, ended?.at),
      ...(step.outcome === undefined ? undefined : { outcome: step.outcome }),
      ...sandboxOf(launched.verification),
      attempts: []
    }
  }

  const ended = endedBy(step)
  const stopped = ended?.state === 'stopped' ? ended.state : undefined

  const base = {
    id: step.id,
    name: step.name,
    kind: step.kind,
    startedAt: step.startedAt,
    ...endOf(step.startedAt, ended?.at)
  }

  switch (step.kind) {
    case 'agent': {
      const latest = step.attempts.at(-1)

      return {
        ...base,
        status: ended?.state ?? (latest === undefined ? 'queued' : attemptState(latest.status, latest.leased)),
        attempts: step.attempts.map(attempt => ({
          id: attempt.id,
          attempt: attempt.attempt,
          status: attemptState(attempt.status, attempt.leased),
          ...(attempt.failureSummary === undefined ? undefined : { failureSummary: attempt.failureSummary })
        })),
        ...(step.agent === undefined ? undefined : { agent: step.agent }),
        ...(step.fallback === undefined ? undefined : { fallback: step.fallback })
      }
    }

    case 'check': {
      const { verification } = step

      const status =
        ended === undefined
          ? verification === undefined
            ? 'queued'
            : verificationState(verification, step.passed)
          : ended.state === 'succeeded' && step.passed === false
            ? 'failed'
            : ended.state

      return {
        ...base,
        status,
        ...sandboxOf(verification),
        attempts:
          verification === undefined
            ? []
            : [
                {
                  id: verification.id,
                  attempt: verification.attempt,
                  status,
                  ...(verification.failureSummary === undefined
                    ? undefined
                    : { failureSummary: verification.failureSummary })
                }
              ]
      }
    }

    case 'question':
      return {
        ...base,
        status: stopped ?? (step.question === undefined ? (ended?.state ?? 'needs_you') : questionState(step.question)),
        attempts: []
      }
    case 'child':
      return {
        ...base,
        status: stopped ?? childState(step) ?? ended?.state ?? 'queued',
        attempts: [],
        ...(step.child === undefined ? undefined : { child: step.child })
      }
    case 'wait':
      return { ...base, status: ended?.state ?? waitingState(run), attempts: [] }
  }
}

/**
 * Groups nodes into columns in order of start: a node starts a new column when it starts after every node in the
 * current column has ended, and otherwise joins it.
 */
export const runGraphColumns = <Node extends { readonly startedAt: string; readonly endedAt?: string }>(
  nodes: readonly Node[]
) => {
  const columns: Node[][] = []
  let open = false
  let endsAt = Number.NEGATIVE_INFINITY

  for (const node of [...nodes].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) {
    const current = columns.at(-1)

    if (current === undefined || (!open && Date.parse(node.startedAt) >= endsAt)) {
      columns.push([node])
      open = false
      endsAt = Number.NEGATIVE_INFINITY
    } else current.push(node)

    if (node.endedAt === undefined) open = true
    else endsAt = Math.max(endsAt, Date.parse(node.endedAt))
  }

  return columns
}

export type TaskBlock = { readonly blocking: string; readonly blocked: string }

/**
 * The Run graph: every Step the Run reached, in columns, and which Child Runs need which (ADR-0072); with the Loop's
 * outline, that outline with each node's state (ADR-0102).
 */
export const runGraph = (...read: Parameters<typeof runGraphInTurns>): RunGraph => inOneGo(runGraphInTurns(...read))

/** `runGraph`, a turn at a time: the outline of a Run with a long journal takes long to work out. */
export const runGraphInTurns = function* (
  run: ReturnedRun,
  steps: readonly RunGraphStep[],
  blocks: readonly TaskBlock[] = [],
  /** The defined Steps' visits that ended, oldest first. */
  visits: readonly RunVisit[] = [],
  outline?: LoopOutline,
  firsts: readonly SettledFirst[] = [],
  { phases = [], maxRounds }: { readonly phases?: readonly RunPhase[]; readonly maxRounds?: number | undefined } = {}
): Turns<RunGraph> {
  const reached = steps.map(step => ({ step, node: nodeOf(run, step) }))
  const columns = runGraphColumns(reached.map(({ node }) => node))
  const waves = runTickets(run, columns.flat(), visits)
  const blocking = new Set(blocks.map(block => `${block.blocking}\n${block.blocked}`))

  const tasked = columns.flat().flatMap(node => {
    const task = node.child?.task

    return task === undefined ? [] : [{ id: node.id, task: task.id }]
  })

  const drawn =
    outline === undefined
      ? undefined
      : yield* runOutlineInTurns(
          outline,
          columns.flat(),
          run,
          firsts,
          new Set(steps.flatMap(step => (failed(step) ? [step.id] : []))),
          phases
        )

  return {
    columns,
    needs: tasked.flatMap(node =>
      tasked
        .filter(needed => blocking.has(`${needed.task}\n${node.task}`))
        .map(needed => ({ from: node.id, to: needed.id }))
    ),
    ...runSteps({
      status: run.status,
      reached: reached.toSorted((a, b) => Date.parse(a.node.startedAt) - Date.parse(b.node.startedAt)),
      phases,
      visits,
      maxRounds,
      outline,
      runOutline: drawn
    }),
    ...(drawn === undefined ? undefined : { outline: drawn }),
    ...(waves === undefined ? undefined : { waves })
  }
}

/** Display states, worst first. */
export const runStateSeverity: readonly RunDisplayState[] = [
  'failed',
  'needs_you',
  'blocked',
  'stopped',
  'partial',
  'paused',
  'running',
  'queued',
  'succeeded'
]

/** One status per column, the worst in it, for a Run row's mini graph (ADR-0072). */
export const runMiniGraph = (graph: Pick<RunGraph, 'columns' | 'waves'>): RunDisplayState[] =>
  runGraphLayout(graph).flatMap(column => {
    const entries = column.kind === 'wave' ? column.tickets : column.nodes
    const worst = runStateSeverity.find(state => entries.some(entry => entry.status === state))

    return worst === undefined ? [] : [worst]
  })

/** Each Step's status, in graph order, for a Run row's Steps summary. */
export const runStepStates = (graph: Pick<RunGraph, 'columns'>): RunDisplayState[] =>
  graph.columns.flat().map(node => node.status)
