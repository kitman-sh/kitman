import {
  ChoiceRecord,
  classify,
  classifyAttemptFailureReason,
  classifierAgreementSignalKey,
  createId,
  experimentMatches,
  FactSnapshot,
  findingFateSignalKey,
  sortUniqueStrings,
  type ClassifierAgreementAttribution,
  type ReviewFindingFate
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  changeRequestTasks,
  classifierRevisions,
  experimentAssignments,
  experiments,
  runClassifications,
  runs,
  signals,
  stepAttempts
} from '@kitman/db'
import {
  emitSignalIn,
  recordOrSupersedeSignalIn,
  replaceSignalHeadIn,
  type SignalDb,
  type SignalValueInput
} from '@kitman/db/signals'
import { eq, and, count, desc, gte, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { experimentHasNeighbourExamplesArm } from './experiment-assignment'
import { resolveProgramAgentWithProvenance } from './loop-catalog'
import { emitOrSupersedeAttemptPriceSignalIn } from './model-price'
import { rootContinuationRunId } from './review-findings'

const decodeChoiceRecord = Schema.decodeUnknownOption(ChoiceRecord)

const decodeReviewOutput = Schema.decodeUnknownOption(Schema.Struct({ blocking: Schema.Boolean }))

const decodeChangeRequestInput = Schema.decodeUnknownOption(
  Schema.Struct({ changeRequestId: Schema.String.check(Schema.isMinLength(1)) })
)

const decodeVerifyResult = Schema.decodeUnknownOption(Schema.Struct({ passed: Schema.Boolean }))

const decodeCountRow = Schema.decodeUnknownOption(Schema.Struct({ total: Schema.Finite }))

const decodeFactSnapshot = Schema.decodeUnknownOption(FactSnapshot)

const sameSortedStrings = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index])

export const stepSubjectId = (runId: string, stepKey: string) => `${runId}:${stepKey}`

export interface AttemptSignalSource {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string | null
  readonly status: string
  readonly choiceRecordJson: ChoiceRecord | null
  readonly launchJson?: { readonly harness?: string | null; readonly ranModel?: string | null } | null | undefined
  readonly tokensReported: boolean | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cachedTokens: number | null
  readonly failureSummary: string | null
  readonly completedAt: Date | null
}

const numberOrUnknown = (value: number | null | undefined): SignalValueInput =>
  value !== null && value !== undefined && RuntimeType.isNumber(value) && Number.isFinite(value)
    ? { kind: 'number', value }
    : { kind: 'unknown' }

const tokenValuesOf = (
  attempt: Pick<AttemptSignalSource, 'tokensReported' | 'inputTokens' | 'outputTokens' | 'cachedTokens'>
) => {
  const reported = attempt.tokensReported === true

  return [
    {
      name: 'tokens.input' as const,
      value: reported ? numberOrUnknown(attempt.inputTokens) : { kind: 'unknown' as const }
    },
    {
      name: 'tokens.output' as const,
      value: reported ? numberOrUnknown(attempt.outputTokens) : { kind: 'unknown' as const }
    },
    {
      name: 'tokens.cache' as const,
      value: reported ? numberOrUnknown(attempt.cachedTokens) : { kind: 'unknown' as const }
    }
  ]
}

const claimedAtMillisOf = (record: ChoiceRecord | undefined): number | undefined => {
  const claimedAt = record?.claim?.claimedAt

  if (claimedAt === undefined) return undefined
  const parsed = Date.parse(claimedAt)

  return Number.isNaN(parsed) ? undefined : parsed
}

/**
 * Emits all attempt-subject platform Signals when a StepAttempt reaches a terminal status.
 * Idempotent per `(attempt, attempt.id, name, attempt.id)`.
 */
export const emitAttemptEndedSignalsIn = (
  tx: SignalDb,
  attempt: AttemptSignalSource,
  at: Date,
  source = 'attempt.ended'
) =>
  Effect.gen(function* () {
    const decoded = decodeChoiceRecord(attempt.choiceRecordJson)
    const record = Option.isSome(decoded) ? decoded.value : undefined
    const claimedMs = claimedAtMillisOf(record)
    const endedAt = attempt.completedAt ?? at
    const served = attempt.status === 'completed'

    const latencyMs =
      served && claimedMs !== undefined && endedAt.getTime() >= claimedMs ? endedAt.getTime() - claimedMs : undefined

    const holdsHit = record?.claim === undefined ? undefined : record.claim.skipped.length

    for (const token of tokenValuesOf(attempt))
      yield* emitSignalIn(tx, {
        workspaceId: attempt.workspaceId,
        teamId: attempt.teamId,
        subjectKind: 'attempt',
        subjectId: attempt.id,
        name: token.name,
        value: token.value,
        unit: token.value.kind === 'number' ? 'tokens' : undefined,
        at: endedAt,
        source,
        key: attempt.id
      })

    yield* emitSignalIn(tx, {
      workspaceId: attempt.workspaceId,
      teamId: attempt.teamId,
      subjectKind: 'attempt',
      subjectId: attempt.id,
      name: 'latency.ms',
      value: numberOrUnknown(latencyMs),
      unit: latencyMs === undefined ? undefined : 'ms',
      at: endedAt,
      source,
      key: attempt.id
    })

    yield* emitSignalIn(tx, {
      workspaceId: attempt.workspaceId,
      teamId: attempt.teamId,
      subjectKind: 'attempt',
      subjectId: attempt.id,
      name: 'served',
      value: { kind: 'boolean', value: served },
      at: endedAt,
      source,
      key: attempt.id
    })

    if (attempt.status === 'failed') {
      const reason = classifyAttemptFailureReason(attempt.failureSummary)

      yield* emitSignalIn(tx, {
        workspaceId: attempt.workspaceId,
        teamId: attempt.teamId,
        subjectKind: 'attempt',
        subjectId: attempt.id,
        name: 'failed.reason',
        value: reason === 'unknown' ? { kind: 'unknown' } : { kind: 'enum', value: reason },
        at: endedAt,
        source,
        key: attempt.id
      })
    }

    yield* emitSignalIn(tx, {
      workspaceId: attempt.workspaceId,
      teamId: attempt.teamId,
      subjectKind: 'attempt',
      subjectId: attempt.id,
      name: 'holds.hit',
      value: numberOrUnknown(holdsHit),
      unit: holdsHit === undefined ? undefined : 'count',
      at: endedAt,
      source,
      key: attempt.id
    })

    yield* emitOrSupersedeAttemptPriceSignalIn(tx, attempt, endedAt, source)
  })

/**
 * Supersedes already-emitted token and `price.usd` Signals when a late token or `ranModel` report arrives for an ended StepAttempt.
 */
export const supersedeAttemptTokenSignalsIn = (
  tx: SignalDb,
  attempt: Pick<
    AttemptSignalSource,
    'id' | 'workspaceId' | 'teamId' | 'tokensReported' | 'inputTokens' | 'outputTokens' | 'cachedTokens' | 'completedAt'
  > &
    Partial<Pick<AttemptSignalSource, 'choiceRecordJson' | 'launchJson'>>,
  at: Date
) =>
  Effect.gen(function* () {
    if (attempt.completedAt === null) return

    for (const token of tokenValuesOf(attempt))
      yield* recordOrSupersedeSignalIn(tx, {
        workspaceId: attempt.workspaceId,
        teamId: attempt.teamId,
        subjectKind: 'attempt',
        subjectId: attempt.id,
        name: token.name,
        value: token.value,
        unit: token.value.kind === 'number' ? 'tokens' : undefined,
        at,
        source: 'attempt.tokens_reported',
        key: attempt.id
      })

    let choiceRecordJson = attempt.choiceRecordJson
    let launchJson = attempt.launchJson

    if (choiceRecordJson === undefined) {
      const [row] = yield* tx
        .select({ choiceRecordJson: stepAttempts.choiceRecordJson, launchJson: stepAttempts.launchJson })
        .from(stepAttempts)
        .where(eq(stepAttempts.id, attempt.id))
        .limit(1)

      if (row === undefined) return
      choiceRecordJson = row.choiceRecordJson
      launchJson = launchJson ?? row.launchJson
    }

    yield* emitOrSupersedeAttemptPriceSignalIn(
      tx,
      { ...attempt, choiceRecordJson: choiceRecordJson ?? null, launchJson: launchJson ?? null },
      at,
      'attempt.tokens_reported'
    )
  })

/**
 * Supersedes attempt and (when no other attempt settles or stays open) step Signals after `refuseOutput`
 * flips an already-completed StepAttempt to `failed`.
 */
export const supersedeRefusedAttemptSignalsIn = (
  tx: SignalDb,
  attempt: Pick<AttemptSignalSource, 'id' | 'workspaceId' | 'teamId' | 'failureSummary'> & {
    readonly runId: string
    readonly stepKey: string
  },
  at: Date,
  source = 'attempt.output_refused'
) =>
  Effect.gen(function* () {
    yield* recordOrSupersedeSignalIn(tx, {
      workspaceId: attempt.workspaceId,
      teamId: attempt.teamId,
      subjectKind: 'attempt',
      subjectId: attempt.id,
      name: 'served',
      value: { kind: 'boolean', value: false },
      at,
      source,
      key: attempt.id
    })

    yield* recordOrSupersedeSignalIn(tx, {
      workspaceId: attempt.workspaceId,
      teamId: attempt.teamId,
      subjectKind: 'attempt',
      subjectId: attempt.id,
      name: 'latency.ms',
      value: { kind: 'unknown' },
      at,
      source,
      key: attempt.id
    })

    const reason = classifyAttemptFailureReason(attempt.failureSummary)

    yield* recordOrSupersedeSignalIn(tx, {
      workspaceId: attempt.workspaceId,
      teamId: attempt.teamId,
      subjectKind: 'attempt',
      subjectId: attempt.id,
      name: 'failed.reason',
      value: reason === 'unknown' ? { kind: 'unknown' } : { kind: 'enum', value: reason },
      at,
      source,
      key: attempt.id
    })

    const siblingAttempts = yield* tx
      .select({ status: stepAttempts.status })
      .from(stepAttempts)
      .where(and(eq(stepAttempts.runId, attempt.runId), eq(stepAttempts.stepKey, attempt.stepKey)))

    const stillOpen = siblingAttempts.some(row => row.status === 'pending' || row.status === 'waiting')
    const anyCompleted = siblingAttempts.some(row => row.status === 'completed')

    if (stillOpen || anyCompleted) return

    const subjectId = stepSubjectId(attempt.runId, attempt.stepKey)

    yield* recordOrSupersedeSignalIn(tx, {
      workspaceId: attempt.workspaceId,
      teamId: attempt.teamId,
      subjectKind: 'step',
      subjectId,
      name: 'served',
      value: { kind: 'boolean', value: false },
      at,
      source,
      key: subjectId
    })

    yield* recordOrSupersedeSignalIn(tx, {
      workspaceId: attempt.workspaceId,
      teamId: attempt.teamId,
      subjectKind: 'step',
      subjectId,
      name: 'attempts.to_serve',
      value: { kind: 'unknown' },
      at,
      source,
      key: subjectId
    })
  })

/**
 * Emits Step-subject Signals with `status: 'canceled'` only when no attempt for the Step remains
 * active (`pending`/`waiting`) and no earlier attempt already `completed`.
 */
export const emitCanceledStepSettledIfDoneIn = (
  tx: SignalDb,
  step: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly runId: string
    readonly stepKey: string
  },
  at: Date,
  source = 'step.settled'
) =>
  Effect.gen(function* () {
    const siblingAttempts = yield* tx
      .select({ status: stepAttempts.status })
      .from(stepAttempts)
      .where(and(eq(stepAttempts.runId, step.runId), eq(stepAttempts.stepKey, step.stepKey)))

    if (siblingAttempts.some(row => row.status === 'pending' || row.status === 'waiting')) return

    if (siblingAttempts.some(row => row.status === 'completed')) return

    yield* emitStepSettledSignalsIn(
      tx,
      {
        workspaceId: step.workspaceId,
        teamId: step.teamId,
        runId: step.runId,
        stepKey: step.stepKey,
        status: 'canceled',
        attemptCount: siblingAttempts.length
      },
      at,
      source
    )
  })

/**
 * Emits Step-subject Signals (`attempts.to_serve`, `served`) when a Step settles.
 */
export const emitStepSettledSignalsIn = (
  tx: SignalDb,
  step: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly runId: string
    readonly stepKey: string
    readonly status: string
    readonly attemptCount?: number | undefined
  },
  at: Date,
  source = 'step.settled'
) =>
  Effect.gen(function* () {
    const subjectId = stepSubjectId(step.runId, step.stepKey)
    const served = step.status === 'completed'

    let attemptsCount = step.attemptCount

    if (attemptsCount === undefined) {
      const [counted] = yield* tx
        .select({ total: count() })
        .from(stepAttempts)
        .where(and(eq(stepAttempts.runId, step.runId), eq(stepAttempts.stepKey, step.stepKey)))

      attemptsCount = counted?.total ?? 1
    }

    yield* emitSignalIn(tx, {
      workspaceId: step.workspaceId,
      teamId: step.teamId,
      subjectKind: 'step',
      subjectId,
      name: 'served',
      value: { kind: 'boolean', value: served },
      at,
      source,
      key: subjectId
    })

    yield* emitSignalIn(tx, {
      workspaceId: step.workspaceId,
      teamId: step.teamId,
      subjectKind: 'step',
      subjectId,
      name: 'attempts.to_serve',
      value: served ? { kind: 'number', value: attemptsCount } : { kind: 'unknown' },
      unit: served ? 'count' : undefined,
      at,
      source,
      key: subjectId
    })
  })

/**
 * Emits `rounds.to_green` on a completed Review Run when `outputJson.blocking === false`.
 * Value is the number of completed Review Runs in the same lineage (same `changeRequestId` or continuation chain)
 * up to and including this Run.
 */
export const emitReviewRunRoundsSignalIn = (
  tx: SignalDb,
  run: typeof runs.$inferSelect,
  outputJson: RuntimeType.JsonValue | null,
  at: Date,
  source = 'review.completed'
) =>
  Effect.gen(function* () {
    if (run.role !== 'review' || run.status !== 'completed') return

    const decodedOutput = decodeReviewOutput(outputJson)

    if (Option.isNone(decodedOutput) || decodedOutput.value.blocking !== false) return

    const decodedInput = decodeChangeRequestInput(run.inputJson)
    const requestedCrId = Option.isSome(decodedInput) ? decodedInput.value.changeRequestId : undefined

    let rounds = 1

    if (requestedCrId !== undefined) {
      const [counted] = yield* tx
        .select({ total: count() })
        .from(runs)
        .where(
          and(
            eq(runs.workspaceId, run.workspaceId),
            eq(runs.role, 'review'),
            eq(runs.status, 'completed'),
            sql`(${runs.inputJson}->>'changeRequestId') = ${requestedCrId}`,
            sql`(coalesce(${runs.completedAt}, ${runs.updatedAt}) AT TIME ZONE 'UTC') <= ${at.toISOString()}::timestamptz`
          )
        )

      rounds = Math.max(1, counted?.total ?? 1)
    } else {
      const rootId = yield* rootContinuationRunId(tx, run)

      const rows = yield* tx.execute(sql`
        WITH RECURSIVE lineage(id) AS (
          SELECT r.id FROM runs r WHERE r.id = ${rootId}
          UNION
          SELECT child.id FROM runs child JOIN lineage l ON child.continues_run_id = l.id
        )
        SELECT count(*)::int AS total
        FROM runs r
        JOIN lineage l ON l.id = r.id
        WHERE r.role = 'review'
          AND r.status = 'completed'
          AND (coalesce(r.completed_at, r.updated_at) AT TIME ZONE 'UTC') <= ${at.toISOString()}::timestamptz
      `)

      const counted = Array.isArray(rows) ? decodeCountRow(rows[0]) : Option.none()

      if (Option.isSome(counted) && counted.value.total > 0) rounds = counted.value.total
    }

    yield* emitSignalIn(tx, {
      workspaceId: run.workspaceId,
      teamId: run.teamId,
      subjectKind: 'run',
      subjectId: run.id,
      name: 'rounds.to_green',
      value: { kind: 'number', value: rounds },
      unit: 'rounds',
      at,
      source,
      key: run.id
    })
  })

/**
 * Emits `ci.result` on the Run when a check Verification (`requestJson IS NOT NULL`) settles.
 */
export const emitVerificationSignalIn = (
  tx: SignalDb,
  verification: {
    readonly id: string
    readonly workspaceId: string
    readonly teamId: string | null
    readonly runId: string
    readonly requestJson: RuntimeType.JsonValue | object | null
    readonly status: string
    readonly resultJson?: RuntimeType.JsonValue | null | undefined
  },
  at: Date,
  source = 'verification.settled'
) =>
  Effect.gen(function* () {
    if (verification.requestJson === null) return

    let value: SignalValueInput = { kind: 'unknown' }

    if (verification.status === 'completed') {
      const decoded = decodeVerifyResult(verification.resultJson)

      if (Option.isSome(decoded)) value = { kind: 'enum', value: decoded.value.passed ? 'passed' : 'failed' }
    } else if (verification.status === 'failed') value = { kind: 'enum', value: 'failed' }
    else if (verification.status === 'canceled') value = { kind: 'enum', value: 'canceled' }

    yield* emitSignalIn(tx, {
      workspaceId: verification.workspaceId,
      teamId: verification.teamId,
      subjectKind: 'run',
      subjectId: verification.runId,
      name: 'ci.result',
      value,
      at,
      source,
      key: verification.id
    })
  })

const runIdForAttemptIn = (tx: SignalDb, stepAttemptId: string | null) =>
  stepAttemptId === null
    ? Effect.undefined
    : tx
        .select({ runId: stepAttempts.runId })
        .from(stepAttempts)
        .where(eq(stepAttempts.id, stepAttemptId))
        .limit(1)
        .pipe(Effect.map(([row]) => row?.runId))

/**
 * Emits `cr.merged` on the ChangeRequest's originating Run (when known) and every linked active Task.
 */
export const emitChangeRequestMergedSignalsIn = (
  tx: SignalDb,
  changeRequest: {
    readonly id: string
    readonly workspaceId: string
    readonly teamId: string | null
    readonly stepAttemptId: string | null
  },
  at: Date,
  taskIds?: readonly string[],
  source = 'change_request.merged'
) =>
  Effect.gen(function* () {
    const runId = yield* runIdForAttemptIn(tx, changeRequest.stepAttemptId)

    if (runId !== undefined)
      yield* emitSignalIn(tx, {
        workspaceId: changeRequest.workspaceId,
        teamId: changeRequest.teamId,
        subjectKind: 'run',
        subjectId: runId,
        name: 'cr.merged',
        value: { kind: 'boolean', value: true },
        at,
        source,
        key: changeRequest.id
      })

    const tasksToEmit =
      taskIds ??
      (yield* tx
        .select({ taskId: changeRequestTasks.taskId })
        .from(changeRequestTasks)
        .where(and(eq(changeRequestTasks.changeRequestId, changeRequest.id), isNull(changeRequestTasks.unlinkedAt)))
        .pipe(Effect.map(rows => rows.map(row => row.taskId))))

    for (const taskId of tasksToEmit)
      yield* emitSignalIn(tx, {
        workspaceId: changeRequest.workspaceId,
        teamId: changeRequest.teamId,
        subjectKind: 'task',
        subjectId: taskId,
        name: 'cr.merged',
        value: { kind: 'boolean', value: true },
        at,
        source,
        key: changeRequest.id
      })
  })

/**
 * Emits `cr.reverted` on the reverted ChangeRequest's originating Run (when known) and every delivered Task.
 */
export const emitChangeRequestRevertedSignalsIn = (
  tx: SignalDb,
  original: {
    readonly id: string
    readonly workspaceId: string
    readonly teamId: string | null
    readonly stepAttemptId: string | null
  },
  taskIds: readonly string[],
  at: Date,
  source = 'change_request.reverted'
) =>
  Effect.gen(function* () {
    const runId = yield* runIdForAttemptIn(tx, original.stepAttemptId)

    if (runId !== undefined)
      yield* emitSignalIn(tx, {
        workspaceId: original.workspaceId,
        teamId: original.teamId,
        subjectKind: 'run',
        subjectId: runId,
        name: 'cr.reverted',
        value: { kind: 'boolean', value: true },
        at,
        source,
        key: original.id
      })

    for (const taskId of taskIds)
      yield* emitSignalIn(tx, {
        workspaceId: original.workspaceId,
        teamId: original.teamId,
        subjectKind: 'task',
        subjectId: taskId,
        name: 'cr.reverted',
        value: { kind: 'boolean', value: true },
        at,
        source,
        key: original.id
      })
  })

/**
 * Emits `rework` on the Task when a new Run starts after a ChangeRequest of that Task has already merged.
 * Key is the new Run id.
 */
export const emitReworkSignalIfNeededIn = (
  tx: SignalDb,
  run: {
    readonly id: string
    readonly workspaceId: string
    readonly teamId: string | null
    readonly taskId: string | null
    readonly createdAt: Date
  },
  source = 'run.rework'
) =>
  Effect.gen(function* () {
    if (run.taskId === null) return

    const [priorMerge] = yield* tx
      .select({ id: changeRequestTasks.changeRequestId })
      .from(changeRequestTasks)
      .where(
        and(
          eq(changeRequestTasks.taskId, run.taskId),
          isNull(changeRequestTasks.unlinkedAt),
          sql`EXISTS (SELECT 1 FROM change_requests cr WHERE cr.id = ${changeRequestTasks.changeRequestId} AND cr.status = 'merged' AND cr.merged_at IS NOT NULL AND (cr.merged_at AT TIME ZONE 'UTC') < ${run.createdAt.toISOString()}::timestamptz AND (cr.step_attempt_id IS NULL OR NOT EXISTS (SELECT 1 FROM step_attempts sa WHERE sa.id = cr.step_attempt_id AND sa.run_id = ${run.id})))`
        )
      )
      .limit(1)

    if (priorMerge === undefined) return

    yield* emitSignalIn(tx, {
      workspaceId: run.workspaceId,
      teamId: run.teamId,
      subjectKind: 'task',
      subjectId: run.taskId,
      name: 'rework',
      value: { kind: 'boolean', value: true },
      at: run.createdAt,
      source,
      key: run.id
    })
  })

/**
 * Emits or supersedes `finding.fate` on every raising StepAttempt of a Review finding.
 * Keyed by `(reviewLineage, findingId, raisingAttemptId)` so fate changes supersede only
 * that finding's Signal on that attempt while leaving other findings untouched.
 */
export const emitFindingFateSignalsIn = (
  tx: SignalDb,
  finding: {
    readonly workspaceId: string
    readonly reviewLineage: string
    readonly findingId: string
    readonly raisedBy: readonly string[]
  },
  fate: ReviewFindingFate,
  at: Date,
  source: string,
  fallbackTeamId?: string | null
) =>
  Effect.gen(function* () {
    if (finding.raisedBy.length === 0) return

    const uniqueAttemptIds = [...new Set(finding.raisedBy)]

    const attemptRows = yield* tx
      .select({ id: stepAttempts.id, teamId: stepAttempts.teamId })
      .from(stepAttempts)
      .where(and(eq(stepAttempts.workspaceId, finding.workspaceId), inArray(stepAttempts.id, uniqueAttemptIds)))

    const teamByAttempt = new Map(attemptRows.map(row => [row.id, row.teamId]))

    for (const attemptId of uniqueAttemptIds) {
      yield* recordOrSupersedeSignalIn(tx, {
        workspaceId: finding.workspaceId,
        teamId: teamByAttempt.get(attemptId) ?? fallbackTeamId ?? null,
        subjectKind: 'attempt',
        subjectId: attemptId,
        name: 'finding.fate',
        value: { kind: 'enum', value: fate },
        at,
        source,
        key: findingFateSignalKey(finding.reviewLineage, finding.findingId, attemptId)
      })
    }
  })

/**
 * Emits `finding.raised` (count) on a raising StepAttempt idempotently (`key = attemptId`).
 */
export const emitFindingRaisedSignalIn = (
  tx: SignalDb,
  input: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly attemptId: string
    readonly count: number
    readonly at: Date
    readonly source: string
  }
) =>
  emitSignalIn(tx, {
    workspaceId: input.workspaceId,
    teamId: input.teamId,
    subjectKind: 'attempt',
    subjectId: input.attemptId,
    name: 'finding.raised',
    value: { kind: 'number', value: input.count },
    unit: 'count',
    at: input.at,
    source: input.source,
    key: input.attemptId
  })

const clearedAgreementSource = 'classifier.correction.cleared'

const clearActiveAgreementSignalIfPresentIn = (
  tx: SignalDb,
  input: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly taskId: string
    readonly classifierId: string
    readonly stage: 'static' | 'model'
    readonly correctionId: string
    readonly at: Date
  }
) =>
  Effect.gen(function* () {
    const key = classifierAgreementSignalKey(input.classifierId, input.stage)

    const [active] = yield* tx
      .select()
      .from(signals)
      .where(
        and(
          eq(signals.workspaceId, input.workspaceId),
          eq(signals.subjectKind, 'task'),
          eq(signals.subjectId, input.taskId),
          eq(signals.name, 'classifier.agreement'),
          eq(signals.key, key),
          sql`NOT EXISTS (SELECT 1 FROM ${signals} AS newer WHERE newer.supersedes = ${signals.id})`
        )
      )
      .limit(1)

    if (active === undefined || active.source === clearedAgreementSource) return

    const attribution: ClassifierAgreementAttribution | null =
      active.attributionJson?.kind === 'classifier.agreement'
        ? { ...active.attributionJson, correctionId: input.correctionId }
        : null

    yield* tx
      .insert(signals)
      .values({
        id: createId(),
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        subjectKind: 'task',
        subjectId: input.taskId,
        name: 'classifier.agreement',
        valueKind: 'unknown',
        valueNumber: null,
        valueBoolean: null,
        valueEnum: null,
        unit: null,
        at: input.at,
        source: clearedAgreementSource,
        key,
        supersedes: active.id,
        attributionJson: attribution
      })
      .onConflictDoNothing()
  })

const resolveModelAgreementExperimentArmIn = (
  tx: SignalDb,
  input: {
    readonly workspaceId: string
    readonly teamId: string
    readonly taskId: string
    readonly stepAttemptId: string | null
    readonly loopId: string
    readonly kitVersionId: string | null
    readonly at: Date
  }
): Effect.Effect<{ readonly experimentId: string; readonly arm: string } | undefined, Error> =>
  Effect.gen(function* () {
    // 1. Exact ground truth from the Classifier StepAttempt's Choice Record (when not a cache hit).
    if (input.stepAttemptId !== null) {
      const [attemptRow] = yield* tx
        .select({ choiceRecordJson: stepAttempts.choiceRecordJson })
        .from(stepAttempts)
        .where(and(eq(stepAttempts.workspaceId, input.workspaceId), eq(stepAttempts.id, input.stepAttemptId)))
        .limit(1)

      const decoded = decodeChoiceRecord(attemptRow?.choiceRecordJson)

      if (Option.isSome(decoded) && decoded.value.arm?.arm !== null && decoded.value.arm?.arm !== undefined) {
        return {
          experimentId: decoded.value.arm.experimentId,
          arm: decoded.value.arm.arm
        }
      }

      return undefined
    }

    // 2. Fallback for cache hits (stepAttemptId is null): look up the Task's sticky assignment
    //    to a live-arm neighbourExamples Experiment that was active at `input.at` and matches
    //    the Classifier target (Team takes precedence over Workspace, most recent first).
    const assignmentRows = yield* tx
      .select({
        experimentId: experimentAssignments.experimentId,
        arm: experimentAssignments.arm,
        teamId: experiments.teamId,
        armsJson: experiments.armsJson,
        matchJson: experiments.matchJson
      })
      .from(experimentAssignments)
      .innerJoin(
        experiments,
        and(
          eq(experiments.id, experimentAssignments.experimentId),
          eq(experiments.workspaceId, experimentAssignments.workspaceId)
        )
      )
      .where(
        and(
          eq(experimentAssignments.workspaceId, input.workspaceId),
          eq(experimentAssignments.unit, 'task'),
          eq(experimentAssignments.unitKey, `task:${input.taskId}`),
          isNull(experiments.deletedAt),
          inArray(experiments.design, ['split', 'canary', 'bandit']),
          isNotNull(experiments.startedAt),
          lte(experiments.startedAt, input.at),
          or(isNull(experiments.stoppedAt), gte(experiments.stoppedAt, input.at)),
          or(isNull(experiments.teamId), eq(experiments.teamId, input.teamId))
        )
      )
      .orderBy(desc(experimentAssignments.assignedAt), desc(experimentAssignments.id))

    const neighbourRows = assignmentRows.filter(row => experimentHasNeighbourExamplesArm(row.armsJson))

    if (neighbourRows.length === 0) return undefined

    const resolvedOwn = yield* resolveProgramAgentWithProvenance(tx, {
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      pinnedVersionId: input.kitVersionId,
      agent: 'classifier'
    })

    const target = {
      agent: {
        id: 'classifier',
        extendsChain: resolvedOwn?.extendsChain ?? ['classifier']
      },
      role: resolvedOwn?.agent.role ?? 'judge',
      loop: input.loopId
    }

    const matching = neighbourRows.filter(row => experimentMatches(row.matchJson, target))
    const picked = matching.find(row => row.teamId !== null) ?? matching[0]

    return picked === undefined ? undefined : { experimentId: picked.experimentId, arm: picked.arm }
  })

/**
 * Evaluates a Classifier's saved predictions (static stage on latest Step Fact snapshot at the revision
 * current when taken, human stage excluded; latest non-pending model result in live or shadow mode)
 * against a newly saved human correction, emitting one `classifier.agreement` Signal per deciding stage.
 * A later correction of the same Task and Classifier supersedes prior active Signals on that stage chain.
 */
export const emitClassifierAgreementSignalsIn = (
  tx: SignalDb,
  input: {
    readonly workspaceId: string
    readonly teamId: string
    readonly taskId: string
    readonly classifierId: string
    readonly classifierName: string
    readonly correctionId: string
    /** Sorted unique tags, or `null` when the correction clears prior tags. */
    readonly tags: readonly string[] | null
    readonly at: Date
  }
) =>
  Effect.gen(function* () {
    const emittedStages = new Set<'static' | 'model'>()

    if (input.tags !== null && input.tags.length > 0) {
      const correctionTags = sortUniqueStrings(input.tags)

      // 1. Static stage: `classify` (human stage excluded) on latest Step Fact snapshot at revision current then.
      const [snapshotRow] = yield* tx
        .select({
          createdAt: stepAttempts.createdAt,
          factsJson: sql<unknown>`${stepAttempts.launchJson}->'facts'`
        })
        .from(stepAttempts)
        .innerJoin(runs, eq(runs.id, stepAttempts.runId))
        .where(
          and(
            eq(stepAttempts.workspaceId, input.workspaceId),
            eq(runs.workspaceId, input.workspaceId),
            eq(runs.taskId, input.taskId),
            sql`jsonb_typeof(${stepAttempts.launchJson}->'facts') = 'object'`
          )
        )
        .orderBy(desc(stepAttempts.createdAt), desc(stepAttempts.id))
        .limit(1)

      if (snapshotRow !== undefined) {
        const decodedFacts = decodeFactSnapshot(snapshotRow.factsJson)

        if (Option.isSome(decodedFacts)) {
          const [rev] = yield* tx
            .select({
              name: classifierRevisions.name,
              revision: classifierRevisions.revision,
              action: classifierRevisions.action,
              cardinality: classifierRevisions.cardinality,
              tagsJson: classifierRevisions.tagsJson,
              stagesJson: classifierRevisions.stagesJson
            })
            .from(classifierRevisions)
            .where(
              and(
                eq(classifierRevisions.classifierId, input.classifierId),
                eq(classifierRevisions.workspaceId, input.workspaceId),
                lte(classifierRevisions.createdAt, snapshotRow.createdAt)
              )
            )
            .orderBy(desc(classifierRevisions.revision))
            .limit(1)

          const staticStages =
            rev !== undefined && rev.action !== 'deleted' ? rev.stagesJson.filter(stage => stage.kind === 'static') : []

          if (rev !== undefined && staticStages.length > 0) {
            const evaluated = classify(
              {
                name: rev.name,
                cardinality: rev.cardinality,
                tags: rev.tagsJson,
                stages: staticStages
              },
              decodedFacts.value,
              undefined
            )

            if (evaluated.value.status === 'known') {
              const predicted = sortUniqueStrings(
                Array.isArray(evaluated.value.value) ? evaluated.value.value : [evaluated.value.value]
              )

              const agrees = sameSortedStrings(predicted, correctionTags)

              yield* replaceSignalHeadIn(
                tx,
                {
                  workspaceId: input.workspaceId,
                  teamId: input.teamId,
                  subjectKind: 'task',
                  subjectId: input.taskId,
                  name: 'classifier.agreement',
                  value: { kind: 'boolean', value: agrees },
                  at: input.at,
                  source: 'classifier.correction',
                  key: classifierAgreementSignalKey(input.classifierId, 'static'),
                  attributionJson: {
                    kind: 'classifier.agreement',
                    classifierId: input.classifierId,
                    classifierName: rev.name,
                    revision: rev.revision,
                    stage: 'static',
                    correctionId: input.correctionId
                  }
                },
                active =>
                  active.attributionJson?.kind !== 'classifier.agreement' ||
                  active.attributionJson.correctionId !== input.correctionId
              )

              emittedStages.add('static')
            }
          }
        }
      }

      // 2. Model stage: latest stored non-pending model result for this Task and Classifier (live or shadow).
      const [latestModel] = yield* tx
        .select({
          classifierName: runClassifications.classifierName,
          classifierRevision: runClassifications.classifierRevision,
          inputHash: runClassifications.inputHash,
          mode: runClassifications.mode,
          status: runClassifications.status,
          tagsJson: runClassifications.tagsJson,
          model: runClassifications.model,
          stepAttemptId: runClassifications.stepAttemptId,
          at: runClassifications.at,
          loopId: runs.loopId,
          kitVersionId: runs.kitVersionId
        })
        .from(runClassifications)
        .innerJoin(runs, eq(runs.id, runClassifications.runId))
        .where(
          and(
            eq(runClassifications.workspaceId, input.workspaceId),
            eq(runs.workspaceId, input.workspaceId),
            eq(runs.taskId, input.taskId),
            eq(runClassifications.classifierId, input.classifierId),
            ne(runClassifications.status, 'pending')
          )
        )
        .orderBy(desc(runClassifications.at), desc(runClassifications.updatedAt), desc(runClassifications.id))
        .limit(1)

      if (
        latestModel !== undefined &&
        latestModel.status === 'tags' &&
        latestModel.tagsJson !== null &&
        latestModel.tagsJson.length > 0
      ) {
        const predicted = sortUniqueStrings(latestModel.tagsJson)
        const agrees = sameSortedStrings(predicted, correctionTags)

        const experimentArm = yield* resolveModelAgreementExperimentArmIn(tx, {
          workspaceId: input.workspaceId,
          teamId: input.teamId,
          taskId: input.taskId,
          stepAttemptId: latestModel.stepAttemptId,
          loopId: latestModel.loopId,
          kitVersionId: latestModel.kitVersionId,
          at: latestModel.at
        })

        yield* replaceSignalHeadIn(
          tx,
          {
            workspaceId: input.workspaceId,
            teamId: input.teamId,
            subjectKind: 'task',
            subjectId: input.taskId,
            name: 'classifier.agreement',
            value: { kind: 'boolean', value: agrees },
            at: input.at,
            source: 'classifier.correction',
            key: classifierAgreementSignalKey(input.classifierId, 'model'),
            attributionJson: {
              kind: 'classifier.agreement',
              classifierId: input.classifierId,
              classifierName: latestModel.classifierName,
              revision: latestModel.classifierRevision,
              stage: 'model',
              mode: latestModel.mode,
              ...(latestModel.model === null ? undefined : { model: latestModel.model }),
              inputHash: latestModel.inputHash,
              correctionId: input.correctionId,
              ...(experimentArm === undefined
                ? undefined
                : { experimentId: experimentArm.experimentId, arm: experimentArm.arm })
            }
          },
          active =>
            active.attributionJson?.kind !== 'classifier.agreement' ||
            active.attributionJson.correctionId !== input.correctionId
        )

        emittedStages.add('model')
      }
    }

    // Supersede any prior active head whose stage did not decide under this correction (including clears).
    for (const stage of ['static', 'model'] as const) {
      if (emittedStages.has(stage)) continue
      yield* clearActiveAgreementSignalIfPresentIn(tx, {
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        taskId: input.taskId,
        classifierId: input.classifierId,
        stage,
        correctionId: input.correctionId,
        at: input.at
      })
    }
  })
