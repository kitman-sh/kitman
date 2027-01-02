import {
  createId,
  JournalChildFailed,
  JournalStepFailed,
  journalFailure,
  journalSuccess,
  safeFailureSummary,
  type BoundaryChange
} from '@kitman/core'
import { agentRoundName, agentRoundOf } from '@kitman/core/agent-round'
import type { JsonValue } from '@kitman/core/runtime-type'
import type { StepTime } from '@kitman/core/step-time'
import { questions, runJournalDeferreds, runs, stepAttempts, workUnits } from '@kitman/db'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from './errors'
import { markLivePairElementOutputIn } from './experiment-pair-elements'
import { isExperimentSideAttempt, settleExperimentSideAttemptIn } from './experiment-side-attempts'
import { boundaryReachedIn, isBaseSync, isChangeApply, isJudgement, judgementSettledIn } from './oversight'
import { recordRunDisplays } from './run-display-record'
import { insertAgentStepUnit, rootRunCreatedAt, type Transaction } from './program-run/agent-step-unit'
import { classifierStepSettledIn, isClassifierStep } from './program-run/classifier-step'
import { wakeStepsWaitingOnClassificationIn } from './program-run/classification-wait'
import { occupationEnded } from './run-idle'
import { enqueueRunDiffStatIn } from './run-diff-stat-records'
import { emitAttemptEndedSignalsIn, emitStepSettledSignalsIn } from './signal-producers'
import { failPendingSteers } from './steering'

export { insertAgentStepUnit, rootRunCreatedAt, type Transaction }

/** The index in `StoredClaimRanks` of a Run's orchestration Work Unit. */
const orchestrationRank = (runId: string) => sql`(
  SELECT CASE
    WHEN ${runs.parentRunId} IS NOT NULL
      OR EXISTS (SELECT 1 FROM work_units earlier WHERE earlier.run_id = ${runs.id}) THEN 0
    WHEN ${runs.inputJson}->>'changeRequestId' IS NOT NULL OR coalesce(${runs.contextJson}, ${runs.inputJson})->>'continuing' IS NOT NULL THEN 1
    ELSE 2
  END
  FROM ${runs} WHERE ${runs.id} = ${runId}
)`

/**
 * What the Run's last program ran out of memory with, for the next one to start with more. Its `times` carry on, as the
 * Run's program may run out three times in all, until the Run is `retried`.
 */
const earlierOutOfMemory = (runId: string, retried: boolean) => sql`(
  SELECT ${retried ? sql`jsonb_set(earlier.out_of_memory_json, '{times}', '0')` : sql`earlier.out_of_memory_json`}
  FROM work_units earlier
  WHERE earlier.run_id = ${runId} AND earlier.kind = 'orchestration' AND earlier.out_of_memory_json IS NOT NULL
  ORDER BY earlier.created_at DESC, earlier.id DESC
  LIMIT 1
)`

export const insertOrchestration = (
  tx: Transaction,
  run: { readonly id: string; readonly workspaceId: string; readonly teamId: string | null },
  now: Date,
  { retried = false }: { readonly retried?: boolean } = {}
) =>
  tx
    .insert(workUnits)
    .values({
      id: createId(),
      workspaceId: run.workspaceId,
      teamId: run.teamId,
      runId: run.id,
      kind: 'orchestration',
      claimRank: orchestrationRank(run.id),
      outOfMemoryJson: earlierOutOfMemory(run.id, retried),
      rootRunCreatedAt: rootRunCreatedAt(run.id),
      createdAt: now,
      updatedAt: now
    })
    .onConflictDoNothing()

export const settleWorkUnit = (
  tx: Transaction,
  workUnitId: string,
  status: 'completed' | 'failed' | 'canceled',
  now: Date
) => tx.update(workUnits).set({ status, settledAt: now, updatedAt: now }).where(eq(workUnits.id, workUnitId))

/**
 * Offers the Run's program again after a deferred resolved. While a lease holds the Run, the offer waits for its
 * release; an unleased Work Unit already reads the new journal when claimed.
 */
export const offerResume = (tx: Transaction, runId: string, now: Date) =>
  Effect.gen(function* () {
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).for('no key update').limit(1)

    if (run === undefined || run.status !== 'running') return

    const [active] = yield* tx
      .select()
      .from(workUnits)
      .where(
        and(eq(workUnits.runId, runId), sql`${workUnits.kind} = 'orchestration'`, sql`${workUnits.status} = 'active'`)
      )
      .for('update')
      .limit(1)

    if (active === undefined) yield* insertOrchestration(tx, run, now)
    else if (active.leaseExpiresAt !== null && active.leaseExpiresAt.getTime() > now.getTime())
      yield* tx.update(runs).set({ resumeRequested: true, updatedAt: now }).where(eq(runs.id, runId))

    yield* occupationEnded(tx, runId, now)
  })

/** What a claim's or let-go's deferred says of the resource: its name, and the claims a let-go ended. */
export type ClaimNote = { readonly resource: string; readonly ends?: readonly string[] }

export const resolveDeferred = (tx: Transaction, runId: string, name: string, exit: JsonValue, claim?: ClaimNote) =>
  Effect.gen(function* () {
    const resolved = yield* tx
      .insert(runJournalDeferreds)
      .values({
        runId,
        name,
        exitJson: exit,
        ...(claim === undefined
          ? undefined
          : { resource: claim.resource, ...(claim.ends === undefined ? undefined : { ends: [...claim.ends] }) })
      })
      .onConflictDoNothing()
      .returning({ name: runJournalDeferreds.name })

    if (resolved.length === 0)
      return yield* new ApplicationError('deferred_already_resolved', `Deferred "${name}" is already resolved`)
  })

/** Resolves a deferred Kitman settles on the program's behalf, then offers the Run again. */
export const settleDeferred = (
  tx: Transaction,
  runId: string,
  name: string,
  exit: JsonValue,
  now: Date,
  claim?: ClaimNote
) =>
  resolveDeferred(tx, runId, name, exit, claim).pipe(
    Effect.catchIf(
      error => error instanceof ApplicationError && error.code === 'deferred_already_resolved',
      () => Effect.void
    ),
    Effect.andThen(offerResume(tx, runId, now))
  )

export type AgentStepResult =
  | {
      readonly status: 'completed'
      readonly output: JsonValue
      readonly revision?: string
      /** What the Runner found the Run's write checkout changed. */
      readonly boundary?: BoundaryChange
    }
  | {
      readonly status: 'failed' | 'canceled'
      readonly reason: string
      /** The error class the Runner failed the Step with, which tells why it failed without reading its reason. */
      readonly code?: string
      /** How a Step that ran past its time budget spent its time, when it waited on a person. */
      readonly time?: StepTime
      /** Raw invalid Output payload preserved for Classifier invalid-output recording. */
      readonly rawOutput?: JsonValue
      /** True when an Experiment side attempt was cancelled to give its slot to waiting live work. */
      readonly yielded?: true
    }

/** The Questions of every attempt at the Step's work the attempt belongs to. */
export const ofStepOf = (
  tx: Pick<Transaction, 'select'>,
  { runId, deferredName }: Pick<typeof stepAttempts.$inferSelect, 'runId' | 'deferredName'>
) =>
  inArray(
    questions.stepAttemptId,
    tx
      .select({ id: stepAttempts.id })
      .from(stepAttempts)
      .where(and(eq(stepAttempts.runId, runId), sql`${stepAttempts.deferredName} IS NOT DISTINCT FROM ${deferredName}`))
  )

/** The Run graph node a Step's journal name belongs to: each round of an agent Step's is its first's. */
export const stepNode = (name: string) => {
  const round = agentRoundOf(name)

  return round === undefined ? name : agentRoundName(round.step, 1)
}

/**
 * Settles a program's agent or `capture` Step: the attempt, the Step's deferred, and the Run's next resume. An agent's
 * accepted Output is a boundary Oversight checks. A judge StepAttempt settles its Judgement instead.
 */
export const settleAgentStep = (
  tx: Transaction,
  attempt: typeof stepAttempts.$inferSelect,
  settled: AgentStepResult,
  now: Date
) =>
  Effect.gen(function* () {
    if (attempt.deferredName === null)
      return yield* new ApplicationError('not_a_program_step', 'StepAttempt was not launched by a program')

    const result: AgentStepResult =
      settled.status === 'completed' ? settled : { ...settled, reason: safeFailureSummary(settled.reason) }

    // The Run before its Judgements: a sibling Step settling at once waits here instead of deadlocking on them.
    yield* tx.select({ id: runs.id }).from(runs).where(eq(runs.id, attempt.runId)).for('no key update')

    if (isExperimentSideAttempt(attempt)) {
      const [endedSideAttempt] = yield* tx
        .update(stepAttempts)
        .set({
          status: result.status,
          ...(result.status === 'completed' ? undefined : { failureSummary: result.reason }),
          completedAt: now,
          updatedAt: now
        })
        .where(eq(stepAttempts.id, attempt.id))
        .returning()

      yield* settleWorkUnit(tx, attempt.id, result.status, now)
      yield* failPendingSteers(tx, attempt.id)
      yield* tx
        .update(questions)
        .set({ status: 'no_longer_needed', closedBecause: 'run_ended', resolvedAt: now, updatedAt: now })
        .where(and(ofStepOf(tx, attempt), eq(questions.status, 'open')))

      return yield* settleExperimentSideAttemptIn(
        tx,
        endedSideAttempt ?? { ...attempt, status: result.status, completedAt: now },
        result,
        now
      )
    }

    const [endedAttempt] = yield* tx
      .update(stepAttempts)
      .set({
        status: result.status,
        ...(result.status === 'completed'
          ? { submittedOutputJson: result.output, revision: result.revision ?? null }
          : { failureSummary: result.reason }),
        completedAt: now,
        updatedAt: now
      })
      .where(eq(stepAttempts.id, attempt.id))
      .returning()

    yield* emitAttemptEndedSignalsIn(tx, endedAttempt ?? { ...attempt, status: result.status, completedAt: now }, now)

    const liveArm = attempt.launchJson?.arm

    if (
      result.status === 'completed' &&
      liveArm !== undefined &&
      (liveArm.design === 'paired' || liveArm.design === 'shadow')
    )
      yield* markLivePairElementOutputIn(tx, liveArm.experimentId, attempt.id, now)
    yield* emitStepSettledSignalsIn(
      tx,
      {
        workspaceId: attempt.workspaceId,
        teamId: attempt.teamId,
        runId: attempt.runId,
        stepKey: attempt.stepKey,
        status: result.status
      },
      now
    )
    yield* settleWorkUnit(tx, attempt.id, result.status, now)
    yield* occupationEnded(tx, attempt.runId, now)
    yield* failPendingSteers(tx, attempt.id)
    // A Step that ends leaves no Question open, an earlier attempt's too: its agent is gone, so an answer would reach no one.
    yield* tx
      .update(questions)
      .set({
        status: 'no_longer_needed',
        closedBecause: 'run_ended',
        pendingAnswerJson: null,
        pendingAnswerSettlesAt: null,
        resolvedAt: now,
        updatedAt: now
      })
      .where(and(ofStepOf(tx, attempt), eq(questions.status, 'open')))
    yield* recordRunDisplays(tx, [attempt.runId], now)

    if (isJudgement(attempt))
      return yield* judgementSettledIn(
        tx,
        { runId: attempt.runId, deferredName: attempt.deferredName },
        result.status === 'completed' ? { status: 'completed', output: result.output } : result
      )

    if (isClassifierStep(attempt)) {
      yield* classifierStepSettledIn(
        tx,
        attempt,
        result.status === 'completed'
          ? { status: 'completed', output: result.output }
          : {
              status: result.status,
              reason: result.reason,
              ...(result.rawOutput === undefined ? undefined : { rawOutput: result.rawOutput })
            },
        now
      )
      yield* wakeStepsWaitingOnClassificationIn(tx, attempt.id, now)

      return
    }

    if (result.status === 'completed' && result.revision !== undefined) {
      yield* tx.update(runs).set({ headRevision: result.revision, updatedAt: now }).where(eq(runs.id, attempt.runId))
      yield* enqueueRunDiffStatIn(tx, { runId: attempt.runId, headSha: result.revision })
    }

    if (
      result.status === 'completed' &&
      attempt.captureJson === null &&
      !isBaseSync(attempt) &&
      !isChangeApply(attempt)
    )
      yield* boundaryReachedIn(tx, attempt, result)

    yield* settleDeferred(
      tx,
      attempt.runId,
      attempt.deferredName,
      result.status === 'completed'
        ? journalSuccess(result.output)
        : journalFailure(
            JournalStepFailed.make({
              step: attempt.stepKey,
              reason: result.reason,
              ...(result.code === undefined ? undefined : { code: result.code }),
              ...(result.time === undefined ? undefined : { time: result.time })
            })
          ),
      now
    )
  })

/** The deferred-name prefix of a Child Run `startChild` started, which no deferred of its parent waits on. */
export const startedChildPrefix = 'start_child/'

/** A settled Child Run resolves its parent's `call` Step with its output or its failure. */
export const settleChild = (tx: Transaction, child: typeof runs.$inferSelect, now: Date) =>
  Effect.gen(function* () {
    // Its parent reads a started child's `run.settled` instead.
    if (
      child.parentRunId === null ||
      child.parentDeferredName === null ||
      child.parentDeferredName.startsWith(startedChildPrefix)
    )
      return

    if (child.status === 'completed') {
      yield* settleDeferred(
        tx,
        child.parentRunId,
        child.parentDeferredName,
        journalSuccess(child.outputJson ?? null),
        now
      )

      return
    }

    yield* settleDeferred(
      tx,
      child.parentRunId,
      child.parentDeferredName,
      journalFailure(
        JournalChildFailed.make({
          step: child.parentDeferredName.replace(/^call\//, ''),
          loop: child.loopId,
          reason: child.failureSummary ?? `Child Run ${child.status}`,
          runId: child.id
        })
      ),
      now
    )
  })
