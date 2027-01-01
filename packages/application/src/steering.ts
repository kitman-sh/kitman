import { createId, journalSuccess, type RunActorRef, type RunSteer, type RunSteerSent } from '@kitman/core'
import { currentDate, parseDate, toDate } from '@kitman/core/time'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  runEventWaits,
  runMessageObservations,
  runMessages,
  runs,
  stepAttempts,
  workUnits,
  type EventWaitAlternative
} from '@kitman/db'
import { encodeJsonStringSync } from '@kitman/core/json'
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, notLike, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError, refuseClosed } from './errors'
import { lockEventWaits } from './event-waits'
import { settleDeferred, type Transaction } from './program-journal'
import { restartOnLatestPmLoopIn } from './program-run/pm-loop-upgrade'
import { pausedLineage } from './runner-eligibility'

const stream = 'steer'

const branchWritersRecipient = 'branch_writers'

/**
 * What a Run's `waitFor` lists in its `or` to wake on a steer queued for the Run's next agent Step, sent after the
 * alternative's `since`, else after the wait started.
 */
export const steeredEvent = 'run.steered'

/** When a wait wakes on a steer, the time a steer must be sent after to wake it. */
export const steeredSince = (wait: {
  readonly eventType: string
  readonly orJson: readonly EventWaitAlternative[] | null
  readonly startedAt: Date
  readonly kind?: string
  readonly filterJson?: JsonValue | null
}) => {
  // Its read already found no steer queued as it started waiting.
  if (wait.kind === 'next_events') return isSteeredRead(wait.filterJson) ? toDate(0) : undefined

  if (wait.eventType === steeredEvent) return wait.startedAt
  const steered = (wait.orJson ?? []).find(other => other.event === steeredEvent)

  return steered === undefined ? undefined : steered.since === undefined ? wait.startedAt : parseDate(steered.since)
}

const isSteeredRead = (filter: JsonValue | null | undefined) => {
  const read = filter ?? undefined

  return RuntimeType.isJsonObject(read) && read.steered === true
}

/** The Run and the Runs above it that work on `branch` of `repoBindingId`. */
const branchLineageOf = (runId: string, repoBindingId: string, branch: string) => sql`(
  WITH RECURSIVE lineage(id, parent_run_id) AS (
    SELECT own.id, own.parent_run_id FROM ${runs} own WHERE own.id = ${runId}
    UNION ALL
    SELECT above.id, above.parent_run_id FROM ${runs} above JOIN lineage ON above.id = lineage.parent_run_id
  )
  SELECT lineage.id FROM lineage JOIN ${runs} onBranch ON onBranch.id = lineage.id
  WHERE onBranch.repo_binding_id = ${repoBindingId} AND onBranch.branch = ${branch}
)`

type Db = KitmanDbValue | Transaction

type MessageRow = typeof runMessages.$inferSelect

/** The lease of a StepAttempt whose claim takes steers into the prompt. */
type StepLease = { readonly stepAttemptId: string; readonly leaseId: string | null }

/** A steer's outcome; RunMessages are immutable, so delivery is recorded as an observation of one. */
type Outcome = {
  readonly delivery: 'delivered' | 'failed'
  readonly stepAttemptId?: string
  /** The lease whose claim took it into the StepAttempt's prompt. */
  readonly leaseId?: string
}

/** What undoes a delivery to a StepAttempt that never started, so the steer waits again. */
const returned = 'returned'

const textOf = (row: MessageRow) => (row.payloadJson.type === 'instruction' ? row.payloadJson.instruction : '')

const addressedTo = (row: MessageRow) => (row.recipientJson.kind === 'step_attempt' ? row.recipientJson.id : undefined)

const outcomesOf = (db: Db, messageIds: readonly string[]) =>
  messageIds.length === 0
    ? Effect.succeed(new Map<string, Outcome>())
    : db
        .select()
        .from(runMessageObservations)
        .where(
          and(
            inArray(runMessageObservations.messageId, [...messageIds]),
            inArray(runMessageObservations.kind, ['delivered', 'failed', returned])
          )
        )
        .orderBy(asc(runMessageObservations.createdAt), asc(runMessageObservations.id))
        .pipe(
          Effect.map(rows => {
            const outcomes = new Map<string, Outcome>()

            for (const row of rows) {
              if (row.kind === returned) {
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

const observe = (
  db: Db,
  rows: readonly MessageRow[],
  { delivery, ...to }: Omit<Outcome, 'delivery'> & { readonly delivery: Outcome['delivery'] | typeof returned },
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
const lockedSteers = (db: Db, where: SQL | undefined) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select()
      .from(runMessages)
      .where(and(eq(runMessages.streamKey, stream), where))
      .orderBy(asc(runMessages.sequence))
      .for('update')

    const outcomes = yield* outcomesOf(
      db,
      rows.map(row => row.id)
    )

    return rows.map(row => ({ row, outcome: outcomes.get(row.id) }))
  })

/** The steers matching `where` that have no outcome yet, oldest first. */
const waiting = (db: Db, where: SQL | undefined) =>
  Effect.map(lockedSteers(db, where), steers =>
    steers.flatMap(({ row, outcome }) => (outcome === undefined ? [row] : []))
  )

// A steer to a StepAttempt is on its Run's stream; naming the Run reads that stream's index, not every Run's messages.
const toStepAttempt = (stepAttemptId: string) =>
  and(
    eq(
      runMessages.rootRunId,
      sql`(select ${stepAttempts.runId} from ${stepAttempts} where ${stepAttempts.id} = ${stepAttemptId})`
    ),
    sql`${runMessages.recipientJson}->>'kind' = 'step_attempt'`,
    sql`${runMessages.recipientJson}->>'id' = ${stepAttemptId}`
  )

/**
 * The agent Step whose Session is live: claimed by a Runner and not settled. A judge's Session, an `applyChange`
 * Step's and one's launched to leave steers are never steered. `writes` narrows it to a Step with a write checkout of that branch.
 */
export const liveStepAttempt = (
  tx: Transaction,
  runId: string,
  now: Date,
  stepAttemptId?: string,
  writes?: { readonly repoBindingId: string; readonly branch: string }
) =>
  tx
    .select({ id: stepAttempts.id })
    .from(stepAttempts)
    .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
    .where(
      and(
        eq(stepAttempts.runId, runId),
        stepAttemptId === undefined ? undefined : eq(stepAttempts.id, stepAttemptId),
        writes === undefined
          ? undefined
          : and(
              eq(stepAttempts.checkout, 'write'),
              eq(stepAttempts.repoBindingId, writes.repoBindingId),
              eq(stepAttempts.branch, writes.branch)
            ),
        eq(stepAttempts.status, 'waiting'),
        isNull(stepAttempts.captureJson),
        isNotNull(workUnits.leaseOwnerId),
        gt(workUnits.leaseExpiresAt, now),
        sql`${stepAttempts.launchJson}->>'steers' IS DISTINCT FROM 'leave'`,
        or(
          isNull(stepAttempts.deferredName),
          and(
            notLike(stepAttempts.deferredName, 'judgement/%'),
            notLike(stepAttempts.deferredName, 'apply/%'),
            notLike(stepAttempts.deferredName, 'experiment/%')
          )
        )
      )
    )
    .orderBy(desc(stepAttempts.createdAt))
    .limit(1)
    .pipe(Effect.map(([live]) => live))

/** Those of the Run's `stepAttemptIds` that go on: their Session is live, or they are parked, leased to no Runner. */
const continuingStepAttempts = (tx: Transaction, runId: string, stepAttemptIds: readonly string[], now: Date) =>
  tx
    .select({ id: stepAttempts.id })
    .from(stepAttempts)
    .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
    .where(
      and(
        eq(stepAttempts.runId, runId),
        inArray(stepAttempts.id, [...stepAttemptIds]),
        eq(stepAttempts.status, 'waiting'),
        or(isNull(workUnits.leaseOwnerId), gt(workUnits.leaseExpiresAt, now))
      )
    )
    .orderBy(asc(stepAttempts.createdAt), asc(stepAttempts.id))

const stepKeysOf = (db: Db, stepAttemptIds: readonly string[]) =>
  stepAttemptIds.length === 0
    ? Effect.succeed(new Map<string, string>())
    : db
        .select({ id: stepAttempts.id, stepKey: stepAttempts.stepKey })
        .from(stepAttempts)
        .where(inArray(stepAttempts.id, [...stepAttemptIds]))
        .pipe(Effect.map(rows => new Map(rows.map(row => [row.id, row.stepKey]))))

const steersFrom = (db: Db, rows: readonly MessageRow[]) =>
  Effect.gen(function* () {
    const outcomes = yield* outcomesOf(
      db,
      rows.map(row => row.id)
    )

    const attemptOf = (row: MessageRow) => addressedTo(row) ?? outcomes.get(row.id)?.stepAttemptId

    const stepKeys = yield* stepKeysOf(
      db,
      rows.flatMap(row => attemptOf(row) ?? [])
    )

    return rows.map(row => {
      const attempt = attemptOf(row)
      const step = attempt === undefined ? undefined : stepKeys.get(attempt)

      return {
        id: row.id,
        text: textOf(row),
        delivery: outcomes.get(row.id)?.delivery ?? 'queued',
        ...(step === undefined ? undefined : { step }),
        ...('actorType' in row.senderJson ? { sender: row.senderJson } : undefined),
        createdAt: row.createdAt.toISOString()
      } satisfies RunSteer
    })
  })

const sentOf = (db: Db, row: MessageRow) =>
  Effect.gen(function* () {
    const [steer] = yield* steersFrom(db, [row])

    if (steer === undefined) return yield* new ApplicationError('not_found', 'Steer not found')

    return { steer, target: addressedTo(row) === undefined ? 'next_step' : 'session' } satisfies RunSteerSent
  })

/**
 * Records a steer as a RunMessage. With a live agent Session (the chosen StepAttempt's, when one is named) of a Run no
 * pause holds, it is addressed to that StepAttempt, whose Runner is woken to push it; otherwise it waits for the Run's
 * next agent Step.
 */
export const sendSteer = (
  tx: Transaction,
  input: {
    readonly runId: string
    readonly stepAttemptId?: string
    readonly text: string
    readonly sender: RunActorRef
    readonly idempotencyKey: string
    readonly now: Date
    /**
     * Only for an agent Step that writes this Run's branch: its live Session's, else the next such Step of this Run or
     * of a Run below it on the same branch. It can wait on a Run that is not running yet, or is blocked.
     */
    readonly branchWriters?: boolean
    /**
     * It answers what the agent of `stepAttemptId` asked: while that attempt goes on it is that agent's alone, also in
     * a Step that leaves steers, one that is parked, and a paused Run.
     */
    readonly asked?: boolean
  }
) =>
  Effect.gen(function* () {
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, input.runId)).for('no key update').limit(1)

    if (run === undefined) return yield* new ApplicationError('not_found', 'Run not found')

    const [sent] = yield* tx
      .select()
      .from(runMessages)
      .where(
        and(
          eq(runMessages.rootRunId, run.id),
          eq(runMessages.streamKey, stream),
          eq(runMessages.idempotencyKey, input.idempotencyKey)
        )
      )
      .limit(1)

    if (sent !== undefined) return yield* sentOf(tx, sent)
    yield* refuseClosed(run)

    const writes =
      input.branchWriters !== true
        ? undefined
        : run.repoBindingId === null || run.branch === null
          ? yield* new ApplicationError('run_not_on_branch', `Run ${run.id} works on no branch`)
          : { repoBindingId: run.repoBindingId, branch: run.branch }

    const waits = writes !== undefined && (run.status === 'pending' || run.status === 'blocked')

    if (run.status !== 'running' && !waits)
      return yield* new ApplicationError(
        'run_not_running',
        `Run ${run.id} is ${run.status}; only a running Run can be steered`
      )

    if (input.stepAttemptId !== undefined) {
      const [chosen] = yield* tx
        .select({ id: stepAttempts.id })
        .from(stepAttempts)
        .where(and(eq(stepAttempts.id, input.stepAttemptId), eq(stepAttempts.runId, run.id)))
        .limit(1)

      if (chosen === undefined) return yield* new ApplicationError('not_found', 'StepAttempt not found in this Run')
    }

    const [held] = yield* tx
      .select({ paused: pausedLineage(run.id) })
      .from(runs)
      .where(eq(runs.id, run.id))

    const [asker] =
      input.asked === true && input.stepAttemptId !== undefined
        ? yield* continuingStepAttempts(tx, run.id, [input.stepAttemptId], input.now)
        : []

    // A paused Run's live agent finishes its Step undisturbed; the steer waits for the next one.
    const live =
      asker ??
      (held?.paused === true || waits
        ? undefined
        : yield* liveStepAttempt(tx, run.id, input.now, input.stepAttemptId, writes))

    const [last] = yield* tx
      .select({ sequence: runMessages.sequence })
      .from(runMessages)
      .where(and(eq(runMessages.rootRunId, run.id), eq(runMessages.streamKey, stream)))
      .orderBy(desc(runMessages.sequence))
      .limit(1)

    const [row] = yield* tx
      .insert(runMessages)
      .values({
        id: createId(),
        workspaceId: run.workspaceId,
        teamId: run.teamId,
        rootRunId: run.id,
        senderJson: input.sender,
        recipientJson:
          live === undefined
            ? { kind: writes === undefined ? 'run' : branchWritersRecipient, id: run.id }
            : { kind: 'step_attempt', id: live.id },
        type: 'instruction',
        streamKey: stream,
        sequence: (last?.sequence ?? 0) + 1,
        payloadJson: { type: 'instruction', instruction: input.text, authority: 'operator' },
        delivery: 'queued',
        idempotencyKey: input.idempotencyKey,
        createdAt: input.now
      })
      .returning()

    if (row === undefined) return yield* new ApplicationError('durability_unavailable', 'The steer was not stored')

    return yield* sentOf(tx, row)
  })

/**
 * Steers the answer to what the agents of `stepAttemptIds` asked to each of them that goes on. When none does, it is a
 * steer to the Run: to its live agent, which may be a retry of one that asked, else to its next agent Step.
 */
export const steerAnswer = (
  tx: Transaction,
  {
    stepAttemptIds,
    ...steer
  }: Pick<Parameters<typeof sendSteer>[1], 'runId' | 'text' | 'sender' | 'idempotencyKey' | 'now'> & {
    readonly stepAttemptIds: readonly string[]
  }
) =>
  Effect.gen(function* () {
    const askers = yield* continuingStepAttempts(tx, steer.runId, stepAttemptIds, steer.now)

    if (askers.length === 0) yield* sendSteer(tx, steer)

    for (const { id } of askers)
      yield* sendSteer(tx, {
        ...steer,
        stepAttemptId: id,
        asked: true,
        idempotencyKey: `${steer.idempotencyKey}:${id}`
      })
  })

const addressedToRun = (runId: string) =>
  and(eq(runMessages.rootRunId, runId), sql`${runMessages.recipientJson}->>'kind' = 'run'`)

/** The first steer still queued for the Run's next agent Step that was sent after `since`; it locks no steer. */
export const steerQueuedSince = (db: Db, runId: string, since: Date) =>
  Effect.gen(function* () {
    const sent = yield* db
      .select({ id: runMessages.id })
      .from(runMessages)
      .where(and(eq(runMessages.streamKey, stream), addressedToRun(runId), gt(runMessages.createdAt, since)))
      .orderBy(asc(runMessages.sequence))

    const outcomes = yield* outcomesOf(
      db,
      sent.map(row => row.id)
    )

    return sent.find(row => !outcomes.has(row.id))
  })

/**
 * Settles each open wait of the Run that wakes on a steer it has queued, a `nextEvents` read that asked for `steered`
 * among them, so a Loop waiting with no agent Step can act on it. A PM Run whose read did not ask, started on a version
 * before reads could, moves to its Loop's latest version, which reads the steer. Its own transaction, after the steer's,
 * takes the locks an Event's delivery does, in its order.
 */
export const wakeSteeredWaits = (db: Db, runId: string) =>
  db.transaction(tx =>
    Effect.gen(function* () {
      const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).limit(1)

      if (run === undefined) return
      yield* lockEventWaits(tx, run.workspaceId)

      const open = yield* tx
        .select()
        .from(runEventWaits)
        .where(
          and(
            eq(runEventWaits.runId, runId),
            isNull(runEventWaits.settledAt),
            or(
              eq(runEventWaits.eventType, steeredEvent),
              sql`${runEventWaits.orJson} @> ${encodeJsonStringSync([{ event: steeredEvent }])}::jsonb`,
              eq(runEventWaits.kind, 'next_events')
            )
          )
        )
        .orderBy(asc(runEventWaits.startedAt), asc(runEventWaits.deferredName))
        .for('update')

      const now = yield* currentDate
      const unsteeredRead = open.find(wait => wait.kind === 'next_events' && !isSteeredRead(wait.filterJson))

      // Moving deletes the Run's `nextEvents` waits; its new version reads again and finds the steer.
      const moved =
        unsteeredRead !== undefined &&
        (yield* steerQueuedSince(tx, runId, toDate(0))) !== undefined &&
        (yield* restartOnLatestPmLoopIn(tx, run, unsteeredRead, now))

      for (const wait of open) {
        if (moved && wait.kind === 'next_events') continue

        const since = steeredSince(wait)
        const steer = since === undefined ? undefined : yield* steerQueuedSince(tx, runId, since)

        if (steer === undefined) continue

        yield* tx
          .update(runEventWaits)
          .set({ settledAt: now })
          .where(and(eq(runEventWaits.runId, runId), eq(runEventWaits.deferredName, wait.deferredName)))
        yield* settleDeferred(
          tx,
          runId,
          wait.deferredName,
          journalSuccess({ type: steeredEvent, payload: { steerId: steer.id } }),
          now
        )
      }
    })
  )

/** A Run's steers, oldest first, with the agent Step each reached. */
export const steersOf = (db: Db, runId: string) =>
  Effect.flatMap(
    db
      .select()
      .from(runMessages)
      .where(and(eq(runMessages.rootRunId, runId), eq(runMessages.streamKey, stream)))
      .orderBy(asc(runMessages.sequence)),
    rows => steersFrom(db, rows)
  )

/** The steers a claim of the StepAttempt may take: its own, the Run's, and those for the writers of a branch it writes. */
const steersForClaimOf = (tx: Transaction, runId: string, stepAttemptId: string) =>
  Effect.gen(function* () {
    const [taker] = yield* tx
      .select({
        checkout: stepAttempts.checkout,
        repoBindingId: stepAttempts.repoBindingId,
        branch: stepAttempts.branch
      })
      .from(stepAttempts)
      .where(eq(stepAttempts.id, stepAttemptId))
      .limit(1)

    const ownRun = or(addressedToRun(runId), toStepAttempt(stepAttemptId))

    return yield* lockedSteers(
      tx,
      taker?.checkout !== 'write' || taker.repoBindingId === null || taker.branch === null
        ? ownRun
        : or(
            ownRun,
            and(
              sql`${runMessages.rootRunId} IN ${branchLineageOf(runId, taker.repoBindingId, taker.branch)}`,
              sql`${runMessages.recipientJson}->>'kind' = ${branchWritersRecipient}`
            )
          )
    )
  })

const takenUnder = (lease: StepLease, outcome: Outcome | undefined) =>
  lease.leaseId !== null && outcome?.leaseId === lease.leaseId && outcome.stepAttemptId === lease.stepAttemptId

/**
 * Hands the Run's waiting steers to a StepAttempt's prompt, with those queued for the writers of a branch on it or a Run
 * above it when the StepAttempt writes that branch; they count as delivered from here. A paused Run keeps them. A claim
 * asked again under the same lease gets those it took before too, as its first reply may never arrive. A StepAttempt that
 * `leaves` steers takes only those addressed to it, which answer what it asked.
 */
export const takeQueuedSteers = (
  tx: Transaction,
  runId: string,
  lease: StepLease,
  { leaves }: { readonly leaves: boolean }
) =>
  Effect.gen(function* () {
    const [held] = yield* tx
      .select({ paused: pausedLineage(runId) })
      .from(runs)
      .where(eq(runs.id, runId))

    if (held === undefined) return []

    const steers = (yield* steersForClaimOf(tx, runId, lease.stepAttemptId)).filter(
      ({ row }) => !leaves || addressedTo(row) === lease.stepAttemptId
    )

    // A repeated claim of a leased Step while paused must leave the deferred steers for after resume.
    const queued = held.paused ? [] : steers.filter(({ outcome }) => outcome === undefined).map(({ row }) => row)

    yield* observe(
      tx,
      queued,
      {
        delivery: 'delivered',
        stepAttemptId: lease.stepAttemptId,
        ...(lease.leaseId === null ? undefined : { leaseId: lease.leaseId })
      },
      'step_brief'
    )

    return steers
      .filter(({ row, outcome }) => queued.includes(row) || takenUnder(lease, outcome))
      .map(({ row }) => textOf(row))
  })

/** The steers a claim took for a StepAttempt that never started under it wait for the Run's next agent Step again. */
export const returnTakenSteers = (tx: Transaction, runId: string, lease: StepLease) =>
  Effect.flatMap(steersForClaimOf(tx, runId, lease.stepAttemptId), steers =>
    observe(
      tx,
      steers.filter(({ outcome }) => takenUnder(lease, outcome)).map(({ row }) => row),
      { delivery: returned, stepAttemptId: lease.stepAttemptId },
      'step_unstarted'
    )
  )

/** Steers addressed to a StepAttempt's live Session that its Runner has not yet reported on. */
export const pendingSteers = (db: Db, stepAttemptId: string) =>
  Effect.map(waiting(db, toStepAttempt(stepAttemptId)), rows =>
    rows.map(row => ({ messageId: row.id, text: textOf(row) }))
  )

/** The Runner's report on a pushed steer; a steer that already has an outcome keeps it. */
export const recordSteerDelivery = (
  db: KitmanDbValue,
  input: { readonly stepAttemptId: string; readonly messageId: string; readonly delivered: boolean }
) =>
  db.transaction(tx =>
    Effect.flatMap(waiting(tx, and(eq(runMessages.id, input.messageId), toStepAttempt(input.stepAttemptId))), rows =>
      observe(tx, rows, { delivery: input.delivered ? 'delivered' : 'failed' }, 'runner')
    )
  )

/** A Session that ended takes its undelivered steers with it. */
export const failPendingSteers = (tx: Transaction, stepAttemptId: string) =>
  Effect.flatMap(waiting(tx, toStepAttempt(stepAttemptId)), rows =>
    observe(tx, rows, { delivery: 'failed' }, 'session_ended')
  )

/** A stopped Run delivers none of its waiting steers. */
export const failRunSteers = (tx: Transaction, runId: string) =>
  Effect.flatMap(waiting(tx, eq(runMessages.rootRunId, runId)), rows =>
    observe(tx, rows, { delivery: 'failed' }, 'run_stopped')
  )
