import { createId } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { runnerLosses, runners } from '@kitman/db'
import { and, count, countDistinct, eq, gte } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'
import { notifyRunnerPeople } from '../runner-people'

export const failedRunner = 'The Runner running this attempt stopped responding'

export const lostEnvironment = 'The Environment running this attempt was lost'

/**
 * A lost Runner is not the Step's own failure, so it uses none of the Step's attempts. A Step lost on this many
 * Runners, or this many times on any, is likely what stops them, so it fails rather than take down the next one.
 */
export const lostRunnersLimit = 3

export const lossesLimit = 20

/** Lost leases on one Runner in a UTC day after which its people hear of it, once that day. */
const repeatedLosses = 2

export type RunnerLoss = {
  readonly runnerId: string
  readonly workspaceId: string
  readonly runId: string
  /** The Step's deferred, the same for each of its attempts. */
  readonly deferredName: string
  readonly workUnitId: string
}

/**
 * Records that a Runner stopped responding in a Step, or gave it back unrun or without its Environment, and why the Step
 * should end, when its losses say so: `lead` says how it was lost.
 */
export const recordLoss = (tx: Transaction, loss: RunnerLoss, now: Date, lead = failedRunner) =>
  Effect.gen(function* () {
    yield* tx.insert(runnerLosses).values({ id: createId(), ...loss, lostAt: now })

    const [lost] = yield* tx
      .select({ times: count(), runners: countDistinct(runnerLosses.runnerId) })
      .from(runnerLosses)
      .where(and(eq(runnerLosses.runId, loss.runId), eq(runnerLosses.deferredName, loss.deferredName)))

    yield* noticeRepeatedLosses(tx, loss.runnerId, now)

    const times = lost?.times ?? 0
    const runnersLost = lost?.runners ?? 0

    if (runnersLost >= lostRunnersLimit)
      return `${lead}, on ${runnersLost} different Runners, so the Step may be what stops them`

    return times >= lossesLimit ? `${lead}, ${times} times, so the Step may be what stops it` : undefined
  })

/** Tells the Runner's people, once a day, that it keeps losing Steps. */
const noticeRepeatedLosses = (tx: Transaction, runnerId: string, now: Date) =>
  Effect.gen(function* () {
    const day = now.toISOString().slice(0, 10)

    const [lost] = yield* tx
      .select({ count: count() })
      .from(runnerLosses)
      .where(and(eq(runnerLosses.runnerId, runnerId), gte(runnerLosses.lostAt, toDate(`${day}T00:00:00.000Z`))))

    if ((lost?.count ?? 0) < repeatedLosses) return

    const [runner] = yield* tx.select().from(runners).where(eq(runners.id, runnerId)).limit(1)

    if (runner === undefined) return

    yield* notifyRunnerPeople(tx, runner, {
      cause: `lost_steps:${day}`,
      message:
        'It stopped responding, or lost the VM of a Step, more than once today. Kitman retried each from its checkpoint.',
      fix: 'Check its host and its logs; Steps it loses keep being retried on a healthy Runner.'
    })
  })
