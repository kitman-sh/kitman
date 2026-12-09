import { Notifications, VisionEventAdmission, type CatalogMeasures } from '@kitman/tasks/application'
import { buildLoopId } from '@kitman/tasks/domain'
import { makeCatalogMeasures, TasksDb } from '@kitman/tasks/infrastructure'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'
import { visionEventsOn } from './vision-events'

/** Catalog recording in the caller's transaction, recording its Vision Events there. */
export const catalogMeasuresIn = <A>(tx: Transaction, use: (catalog: CatalogMeasures['Service']) => Effect.Effect<A>) =>
  Effect.gen(function* () {
    const notifications = yield* Notifications

    return yield* Effect.flatMap(makeCatalogMeasures, use).pipe(
      // SAFETY: both are drizzle's effect-postgres database over the one PgClient; a transaction's handle takes the same queries.
      Effect.provideService(TasksDb, tx as TasksDb['Service']),
      Effect.provideService(VisionEventAdmission, visionEventsOn(tx, notifications))
    )
  })

const ended = ['completed', 'failed', 'canceled', 'expired']

type BuildRun = {
  readonly id: string
  readonly taskId: string | null
  readonly teamId: string | null
  readonly loopId: string
  readonly status: string
  readonly completedAt: Date | null
}

const buildMovedIn = (
  tx: Transaction,
  { id, taskId, teamId, loopId }: BuildRun,
  trigger: { readonly key: string; readonly at: Date; readonly readAsOf: boolean }
) =>
  taskId === null || loopId !== buildLoopId
    ? Effect.void
    : catalogMeasuresIn(tx, catalog =>
        catalog.recompute([{ kind: 'task', taskId, build: { runId: id, teamId } }], {
          ...trigger,
          measures: ['build_finish_rate']
        })
      ).pipe(Effect.orDie)

/**
 * A Build that ended, however it ended, moves build_finish_rate as at its end: a resumed Run's earlier outcome no longer
 * counts. A resumed Run that ends again is another fact.
 */
export const buildEndedIn = (tx: Transaction, run: BuildRun) =>
  run.completedAt === null || !ended.includes(run.status)
    ? Effect.void
    : buildMovedIn(tx, run, {
        key: `run-${run.id}-ended-${run.completedAt.getTime()}`,
        at: run.completedAt,
        readAsOf: true
      })

/** A resumed Build's earlier outcome no longer counts, and no history keeps it for a Schedule fire read later. */
export const buildResumedIn = (tx: Transaction, run: BuildRun, at: Date) =>
  buildMovedIn(tx, run, { key: `run-${run.id}-resumed-${at.getTime()}`, at, readAsOf: false })

/** A change to a task_releases row moves released_tasks of the Mission it records, as at `at`. */
export type TaskReleaseChange = {
  readonly id: string
  readonly taskId: string
  readonly missionId: string | null
  /** What changed, with the time it changed to: a row written, reverted, or dated to an earlier Release. */
  readonly change: string
}

export const taskReleaseChangedIn = (tx: Transaction, rows: readonly TaskReleaseChange[], at: Date) =>
  rows.length === 0
    ? Effect.void
    : catalogMeasuresIn(tx, catalog =>
        Effect.forEach(
          rows,
          ({ id, missionId, change }) =>
            missionId === null
              ? Effect.void
              : catalog.recompute([{ kind: 'release', rowId: id }], {
                  key: `${id}-${change}`,
                  at,
                  readAsOf: true,
                  measures: ['released_tasks']
                }),
          { discard: true }
        )
      )
