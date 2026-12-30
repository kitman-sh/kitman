import { runActorId, safeFailureSummary, type Run, type RunSandbox } from '@kitman/core'
import { runs } from '@kitman/db'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from '../errors'
import type { Transaction } from '../program-journal'
import { lockedUnsettled, pauseIn, unpauseIn } from '../run-pause'
import { stopIn } from './lifecycle'
import { type ProgramLease, type StoreContext, requireGranted, unsettledStatuses } from './shared'

/** A Child Run as its parent lists it. */
export type ChildRun = {
  readonly runId: string
  readonly loop: string
  /** The parent's Step that started it, by its name. */
  readonly step?: string
  readonly status: Run['status']
  readonly paused: boolean
  readonly sandbox?: RunSandbox
}

export type ChildControl = { readonly runId: string; readonly reason: string }

export interface ChildRunsStore {
  /** Cancels a Child Run the lease's Run started, with `reason` on the child; one that settled is left as it is. */
  readonly stopChild: (lease: ProgramLease, stop: ChildControl) => Effect.Effect<ChildRun, Error>
  /** Pauses a Child Run the lease's Run started, keeping its journal, open waits and pending handlers. */
  readonly pauseChild: (lease: ProgramLease, pause: ChildControl) => Effect.Effect<ChildRun, Error>
  /** Resumes a Child Run the lease's Run paused, from where it was held. */
  readonly resumeChild: (lease: ProgramLease, resume: ChildControl) => Effect.Effect<ChildRun, Error>
  /** The lease's Run's Child Runs, oldest first. */
  readonly childRuns: (lease: ProgramLease) => Effect.Effect<readonly ChildRun[], Error>
}

const childRunOf = (row: typeof runs.$inferSelect): ChildRun => ({
  runId: row.id,
  loop: row.loopId,
  ...(row.parentDeferredName === null
    ? undefined
    : {
        step: row.parentDeferredName.slice(row.parentDeferredName.indexOf('/') + 1)
      }),
  status: row.status,
  paused: row.pausedAt !== null,
  ...(row.sandbox === null ? undefined : { sandbox: row.sandbox })
})

/** A Run's Child Runs with their status, oldest first. */
export const childRunsOf = (tx: Transaction, runId: string) =>
  Effect.map(
    tx.select().from(runs).where(eq(runs.parentRunId, runId)).orderBy(asc(runs.createdAt), asc(runs.id)),
    rows => rows.map(childRunOf)
  )

const ownChild = (tx: Transaction, parentRunId: string, runId: string) =>
  Effect.gen(function* () {
    const [child] = yield* tx
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.parentRunId, parentRunId)))
      .limit(1)

    if (child === undefined)
      return yield* new ApplicationError('run_not_child', `Run ${runId} is not a Child Run this Run started`)

    return child
  })

const reread = (tx: Transaction, runId: string) =>
  Effect.map(tx.select().from(runs).where(eq(runs.id, runId)).limit(1), ([row]) => row)

/** The parent, locked with its lease, and then its own Child Run `runId`: a Child's parent is locked first. */
const leasedChild = (tx: Transaction, lease: ProgramLease, runId: string) =>
  Effect.gen(function* () {
    const parent = yield* requireGranted(tx, lease, 'call')

    return { parent, child: yield* ownChild(tx, parent.id, runId) }
  })

const actorOf = (parentRunId: string) => ({
  actorType: 'agent' as const,
  actorId: runActorId(parentRunId)
})

export const childRunsStore = ({ db, noticed }: StoreContext): ChildRunsStore => ({
  stopChild: (lease, { runId, reason }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const { child } = yield* leasedChild(tx, lease, runId)

          if (unsettledStatuses.includes(child.status)) yield* stopIn(tx, child.id, safeFailureSummary(reason))

          return childRunOf((yield* reread(tx, child.id)) ?? child)
        })
      )
      .pipe(noticed),
  pauseChild: (lease, { runId, reason }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const { parent, child } = yield* leasedChild(tx, lease, runId)

          return childRunOf(yield* pauseIn(tx, child.id, actorOf(parent.id), reason))
        })
      )
      .pipe(noticed),
  resumeChild: (lease, { runId, reason }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { parent, child } = yield* leasedChild(tx, lease, runId)
        const held = yield* lockedUnsettled(tx, child.id, 'resumed')

        if (held.pausedAt === null) return childRunOf(held)

        if (held.pausedByJson?.actorId !== runActorId(parent.id))
          return yield* new ApplicationError(
            'run_paused_by_another',
            `Run ${child.id} was paused by someone else, so only a person can resume it`
          )

        return childRunOf(yield* unpauseIn(tx, held, actorOf(parent.id), reason))
      })
    ),
  childRuns: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const parent = yield* requireGranted(tx, lease, 'call')

        return yield* childRunsOf(tx, parent.id)
      })
    )
})
