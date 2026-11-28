import type { Question, Run, RunDisplayState, RunGraph, RunGraphNode, StepAttempt, StepFallback } from './loop'

type Reached = {
  readonly id: string
  readonly name: string
  /** When the journal recorded its launch. */
  readonly startedAt: string
  /** When the journal recorded its deferred resolved, and whether with success. */
  readonly resolved?: { readonly at: string; readonly ok: boolean }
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
      readonly fallback?: StepFallback | undefined
    })
  | (Reached & {
      readonly kind: 'check'
      readonly verification?: {
        readonly id: string
        readonly attempt: number
        readonly status: 'waiting' | 'completed' | 'failed' | 'canceled'
        readonly leased: boolean
        readonly failureSummary?: string
      }
      /** Every check passed or already failed on the baseline. */
      readonly passed?: boolean
    })
  | (Reached & { readonly kind: 'question'; readonly question?: Question['status'] })
  | (Reached & { readonly kind: 'child'; readonly child?: RunGraphNode['child'] })
  | (Reached & { readonly kind: 'wait' })
  | {
      readonly kind: 'activity'
      readonly id: string
      readonly name: string
      readonly recordedAt: string
      readonly ok: boolean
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
    case 'cancelled':
      return 'stopped'
  }
}

const verificationState = (
  verification: NonNullable<Extract<RunGraphStep, { kind: 'check' }>['verification']>,
  passed: boolean | undefined
): RunDisplayState => {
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

const nodeOf = (run: Pick<Run, 'status'>, step: RunGraphStep): RunGraphNode => {
  if (step.kind === 'activity') {
    const status = step.ok ? 'succeeded' : 'failed'

    return {
      id: step.id,
      name: step.name,
      kind: step.kind,
      status,
      startedAt: step.recordedAt,
      endedAt: step.recordedAt,
      attempts: []
    }
  }

  const ended = step.resolved === undefined ? undefined : { endedAt: step.resolved.at }
  const resolvedState = step.resolved === undefined ? undefined : step.resolved.ok ? 'succeeded' : 'failed'
  const base = { id: step.id, name: step.name, kind: step.kind, startedAt: step.startedAt, ...ended }

  switch (step.kind) {
    case 'agent': {
      const latest = step.attempts.at(-1)

      return {
        ...base,
        status: resolvedState ?? (latest === undefined ? 'queued' : attemptState(latest.status, latest.leased)),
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
        step.resolved === undefined
          ? verification === undefined
            ? 'queued'
            : verificationState(verification, step.passed)
          : step.resolved.ok && step.passed !== false
            ? 'succeeded'
            : 'failed'

      return {
        ...base,
        status,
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
        status: step.question === undefined ? (resolvedState ?? 'needs_you') : questionState(step.question),
        attempts: []
      }
    case 'child':
      return {
        ...base,
        status: step.child?.display.state ?? resolvedState ?? 'queued',
        attempts: [],
        ...(step.child === undefined ? undefined : { child: step.child })
      }
    case 'wait':
      return { ...base, status: resolvedState ?? (settled.includes(run.status) ? 'stopped' : 'running'), attempts: [] }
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

/** The Run graph: every Step the Run reached, in columns, and which Child Runs need which (ADR-0072). */
export const runGraph = (
  run: Pick<Run, 'status'>,
  steps: readonly RunGraphStep[],
  blocks: readonly TaskBlock[] = []
): RunGraph => {
  const columns = runGraphColumns(steps.map(step => nodeOf(run, step)))
  const blocking = new Set(blocks.map(block => `${block.blocking}\n${block.blocked}`))

  const tasked = columns.flat().flatMap(node => {
    const task = node.child?.task

    return task === undefined ? [] : [{ id: node.id, task: task.id }]
  })

  return {
    columns,
    needs: tasked.flatMap(node =>
      tasked
        .filter(needed => blocking.has(`${needed.task}\n${node.task}`))
        .map(needed => ({ from: node.id, to: needed.id }))
    )
  }
}

const severity: readonly RunDisplayState[] = [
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
export const runMiniGraph = (graph: Pick<RunGraph, 'columns'>): RunDisplayState[] =>
  graph.columns.flatMap(column => {
    const worst = severity.find(state => column.some(node => node.status === state))

    return worst === undefined ? [] : [worst]
  })
