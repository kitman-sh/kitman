import { createId } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { runMessageObservations, runMessages, stepAttempts } from '@kitman/db'
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import type { Transaction } from './program-run/agent-step-unit'

type Db = KitmanDbValue | Transaction

export type SteerMessageRow = typeof runMessages.$inferSelect

/** A steer's outcome; RunMessages are immutable, so delivery is recorded as an observation of one. */
export type SteerOutcome = {
  readonly delivery: 'delivered' | 'failed'
  readonly stepAttemptId?: string
  /** The lease whose claim took it into the StepAttempt's prompt. */
  readonly leaseId?: string
}

/** What undoes a delivery to a StepAttempt that never started, so the steer waits again. */
export const steerReturned = 'returned'

export const steerStream = 'steer'

export const steerOutcomesOf = (db: Db, messageIds: readonly string[]) =>
  messageIds.length === 0
    ? Effect.succeed(new Map<string, SteerOutcome>())
    : db
        .select()
        .from(runMessageObservations)
        .where(
          and(
            inArray(runMessageObservations.messageId, [...messageIds]),
            inArray(runMessageObservations.kind, ['delivered', 'failed', steerReturned])
          )
        )
        .orderBy(asc(runMessageObservations.createdAt), asc(runMessageObservations.id))
        .pipe(
          Effect.map(rows => {
            const outcomes = new Map<string, SteerOutcome>()

            for (const row of rows) {
              if (row.kind === steerReturned) {
                outcomes.delete(row.messageId)
                continue
              }

              const recorded = RuntimeType.toJsonValue(row.actorJson)
              const { stepAttemptId, leaseId } = RuntimeType.isJsonObject(recorded) ? recorded : {}

              outcomes.set(row.messageId, {
                delivery: row.kind === 'delivered' ? 'delivered' : 'failed',
                ...(RuntimeType.isString(stepAttemptId) ? { stepAttemptId } : undefined),
                ...(RuntimeType.isString(leaseId) ? { leaseId } : undefined)
              })
            }

            return outcomes
          })
        )

export const observeSteers = (
  db: Db,
  rows: readonly SteerMessageRow[],
  {
    delivery,
    ...to
  }: Omit<SteerOutcome, 'delivery'> & { readonly delivery: SteerOutcome['delivery'] | typeof steerReturned },
  by: string
) =>
  rows.length === 0
    ? Effect.void
    : db
        .insert(runMessageObservations)
        .values(
          rows.map(row => ({
            id: createId(),
            workspaceId: row.workspaceId,
            messageId: row.id,
            kind: delivery,
            actorJson: { kind: by, ...to },
            // The latest observation holds, and a transaction that waited for a lock began before the one it follows.
            createdAt: sql`clock_timestamp()`
          }))
        )
        .pipe(Effect.asVoid)

/** The steers matching `where`, locked, each with its outcome once it has one, oldest first. */
export const lockedSteers = (db: Db, where: SQL | undefined) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select()
      .from(runMessages)
      .where(and(eq(runMessages.streamKey, steerStream), where))
      .orderBy(asc(runMessages.sequence))
      .for('update')

    const outcomes = yield* steerOutcomesOf(
      db,
      rows.map(row => row.id)
    )

    return rows.map(row => ({ row, outcome: outcomes.get(row.id) }))
  })

/** The steers matching `where` that have no outcome yet, oldest first. */
export const waitingSteers = (db: Db, where: SQL | undefined) =>
  Effect.map(lockedSteers(db, where), steers =>
    steers.flatMap(({ row, outcome }) => (outcome === undefined ? [row] : []))
  )

// A steer to a StepAttempt is on its Run's stream; naming the Run reads that stream's index, not every Run's messages.
export const steerToStepAttempt = (stepAttemptId: string) =>
  and(
    eq(
      runMessages.rootRunId,
      sql`(select ${stepAttempts.runId} from ${stepAttempts} where ${stepAttempts.id} = ${stepAttemptId})`
    ),
    sql`${runMessages.recipientJson}->>'kind' = 'step_attempt'`,
    sql`${runMessages.recipientJson}->>'id' = ${stepAttemptId}`
  )

/** A Session that ended takes its undelivered steers with it. */
export const failPendingSteers = (tx: Transaction, stepAttemptId: string) =>
  Effect.flatMap(waitingSteers(tx, steerToStepAttempt(stepAttemptId)), rows =>
    observeSteers(tx, rows, { delivery: 'failed' }, 'session_ended')
  )
