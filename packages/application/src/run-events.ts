import {
  canonicalSha256,
  type DraftedAnswer,
  proposalRepliedEvent,
  questionRepliedEvent,
  questionSettledEvent,
  reportedUnsettled,
  runFailedEvent,
  runPartialEvent,
  runQuestionAskedEvent,
  runSettledEvent,
  safeFailureSummary,
  type Event,
  type RunContext
} from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import {
  cataloguedErrorClass,
  failedDeferredName,
  type RunFailureRecord,
  runFailureStep
} from '@kitman/core/bug-evidence'
import { programErrorClass } from '@kitman/core/program-failure'
import type { RunnerHostCause } from '@kitman/core/runner-host-cause'
import type { QuestionClosedReason } from '@kitman/core/loop'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import {
  missions,
  runnerLosses,
  runners,
  runs,
  runVerifications,
  stepAttempts,
  tasks,
  teams,
  visions,
  workUnits
} from '@kitman/db'
import { and, asc, desc, eq, inArray, isNotNull, ne, not, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import { storeEventIn } from './event.service'
import { intakeIn } from './program-events'
import type { Transaction } from './program-journal'
import { openChangeRequestOf, readsPartial } from './notifications'
import { readRunFailure } from './run-failure'
import { missionLandMergedIn } from './mission-land-merged'
import { ancestorDepth } from './mission-of-run'
import { classifierAttempt, currentRunsBelow, failedCheck, reportsUnsettled, unstartedJudge } from './runs-below'
import { branchSyncEndedIn } from './branch-sync-records'
import { pmRunEndedIn } from './pm'

type RunRow = typeof runs.$inferSelect

type Subjects = { readonly missionId?: string; readonly visionId?: string }

const missionVision = (tx: Transaction, workspaceId: string, missionId: string) =>
  Effect.map(
    tx
      .select({ visionId: missions.visionId })
      .from(missions)
      .where(and(eq(missions.id, missionId), eq(missions.workspaceId, workspaceId)))
      .limit(1),
    ([row]): Subjects => ({ missionId, ...(row?.visionId == null ? undefined : { visionId: row.visionId }) })
  )

const ownSubjects = (
  tx: Transaction,
  run: Pick<RunRow, 'workspaceId' | 'taskId'> & { readonly context: RunContext | null }
) =>
  Effect.gen(function* () {
    if (run.taskId !== null) {
      const [task] = yield* tx
        .select({ missionId: tasks.missionId })
        .from(tasks)
        .where(eq(tasks.id, run.taskId))
        .limit(1)

      if (task?.missionId != null) return yield* missionVision(tx, run.workspaceId, task.missionId)
    }

    if (run.context?.mission !== undefined) return yield* missionVision(tx, run.workspaceId, run.context.mission.id)

    return run.context?.vision === undefined ? {} : { visionId: run.context.vision.id }
  })

/**
 * The Mission and Vision a Run works for: its Task's Mission, else its Run Context's mission, with that Mission's
 * Vision, else its Run Context's vision; a Child Run with none of its own takes its nearest ancestor's.
 */
export const runSubjectsIn = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    let current: Pick<RunRow, 'workspaceId' | 'taskId' | 'parentRunId'> & { readonly context: RunContext | null } = {
      ...run,
      context: run.contextJson
    }

    for (let depth = 0; depth < ancestorDepth; depth++) {
      const subjects = yield* ownSubjects(tx, current)

      if (subjects.missionId !== undefined || subjects.visionId !== undefined || current.parentRunId === null)
        return subjects

      const [parent] = yield* tx
        .select({
          workspaceId: runs.workspaceId,
          taskId: runs.taskId,
          parentRunId: runs.parentRunId,
          context: runs.contextJson
        })
        .from(runs)
        .where(eq(runs.id, current.parentRunId))
        .limit(1)

      if (parent === undefined) return subjects
      current = parent
    }

    return {}
  })

export const runEvent = (
  run: RunRow,
  of: {
    readonly eventType: string
    readonly at: Date
    readonly occurrence: string
    readonly subjects: Subjects
    readonly correlation?: { readonly parentRunId: string } | undefined
    readonly data: JsonObject
  }
): Event => {
  const time = of.at.toISOString()
  const scope = `${of.eventType}:${run.id}`
  const id = `${scope}:${of.occurrence}`
  const producer = { kind: 'run', id: run.id }

  return {
    contractVersion: 'run.v1',
    id,
    workspaceId: run.workspaceId,
    ...(run.teamId === null ? undefined : { teamId: run.teamId }),
    sourceKind: 'domain',
    eventType: of.eventType,
    source: {
      kind: 'domain',
      producer,
      transactionId: id,
      eventId: id,
      aggregate: { kind: 'run', id: run.id },
      aggregateVersion: run.resourceVersion
    },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject: { kind: 'run', id: run.id },
    correlation: { ...of.subjects, ...of.correlation },
    occurredAt: time,
    receivedAt: time,
    ordering: { key: `run:${run.id}`, guarantee: 'transaction', gapPolicy: 'process_arrival' },
    payload: {
      schema: {
        kind: 'typebox_ref',
        name: of.eventType,
        version: '1',
        sha256: canonicalSha256({ eventType: of.eventType, version: '1' })
      },
      data: of.data,
      digest: canonicalSha256(of.data)
    },
    deduplication: { scope, keyDigest: canonicalSha256(of.occurrence), basis: 'transaction_event' },
    createdAt: time
  }
}

/** Records the Event for a Run in a Mission or Vision; one in neither records none. */
const recordFor = (tx: Transaction, run: RunRow, event: (subjects: Subjects) => Effect.Effect<Event, Error>) =>
  Effect.gen(function* () {
    const subjects = yield* runSubjectsIn(tx, run)

    if (subjects.missionId === undefined && subjects.visionId === undefined) return

    yield* intakeIn(tx, yield* storeEventIn(tx, yield* event(subjects)))
  })

type HostFailed = { readonly hostCause: RunnerHostCause; readonly runnerId: string | null }

type SettledUnit = { readonly hostCause: RunnerHostCause | null; readonly runnerId: string | null }

const hostFailedOf = ([unit]: readonly SettledUnit[]): HostFailed | undefined =>
  unit?.hostCause == null ? undefined : { hostCause: unit.hostCause, runnerId: unit.runnerId }

/** The host cause the Runner that held it reported for the newest Work Unit of the Run's Step `deferredName`. */
const stepHostFailureIn = (tx: Transaction, runId: string, deferredName: string) =>
  Effect.gen(function* () {
    const attempt = yield* tx
      .select({ hostCause: workUnits.hostCause, runnerId: workUnits.hostRunnerId })
      .from(stepAttempts)
      .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
      .where(and(eq(stepAttempts.runId, runId), eq(stepAttempts.deferredName, deferredName)))
      .orderBy(desc(stepAttempts.attempt))
      .limit(1)

    if (attempt.length > 0) return hostFailedOf(attempt)

    return hostFailedOf(
      yield* tx
        .select({ hostCause: workUnits.hostCause, runnerId: workUnits.hostRunnerId })
        .from(runVerifications)
        .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
        .where(and(eq(runVerifications.runId, runId), eq(runVerifications.deferredName, deferredName)))
        .limit(1)
    )
  })

/** The host cause the Runner that held it reported for the Run's newest failed program Work Unit. */
const programHostFailureIn = (tx: Transaction, runId: string) =>
  Effect.map(
    tx
      .select({ hostCause: workUnits.hostCause, runnerId: workUnits.hostRunnerId })
      .from(workUnits)
      .where(and(eq(workUnits.runId, runId), eq(workUnits.kind, 'orchestration'), eq(workUnits.status, 'failed')))
      .orderBy(desc(workUnits.settledAt))
      .limit(1),
    hostFailedOf
  )

const runnerNameIn = (tx: Transaction, runnerId: string) =>
  Effect.map(
    tx.select({ name: runners.name }).from(runners).where(eq(runners.id, runnerId)).limit(1),
    ([runner]) => runner?.name
  )

/** The Team of the Run of the PM that drives the subjects: their Vision's, else their Mission's. */
const pmTeamIn = (tx: Transaction, { missionId, visionId }: Subjects) =>
  Effect.gen(function* () {
    if (visionId !== undefined) {
      const [pm] = yield* tx
        .select({ teamId: runs.teamId })
        .from(visions)
        .innerJoin(runs, eq(runs.id, visions.pmRunId))
        .where(eq(visions.id, visionId))
        .limit(1)

      return pm?.teamId ?? undefined
    }

    if (missionId === undefined) return undefined

    const [pm] = yield* tx
      .select({ teamId: runs.teamId })
      .from(missions)
      .innerJoin(runs, eq(runs.id, missions.pmRunId))
      .where(eq(missions.id, missionId))
      .limit(1)

    return pm?.teamId ?? undefined
  })

/**
 * Whether someone who may read the Run of the PM that drives it, its Vision's or else its Mission's, may not read the
 * Run: its Team is private and not that PM's, or it has no Task and its Mission is private within a Vision. As
 * `readableRun` reads both.
 */
const restrictedIn = (tx: Transaction, run: RunRow, subjects: Subjects) =>
  Effect.gen(function* () {
    const [team] =
      run.teamId === null
        ? []
        : yield* tx.select({ visibility: teams.visibility }).from(teams).where(eq(teams.id, run.teamId)).limit(1)

    if (team?.visibility === 'private' && run.teamId !== (yield* pmTeamIn(tx, subjects))) return true

    if (run.taskId !== null || subjects.missionId === undefined || subjects.visionId === undefined) return false

    const [mission] = yield* tx
      .select({ visibility: missions.visibility })
      .from(missions)
      .where(eq(missions.id, subjects.missionId))
      .limit(1)

    return mission?.visibility === 'private'
  })

/** What a Run's Event says of the Runner host that stopped it, `restricted` when its PM may name it nowhere. */
const hostFacts = (tx: Transaction, run: RunRow, subjects: Subjects, failed: HostFailed | undefined) =>
  Effect.gen(function* () {
    if (failed === undefined) return {}

    const runnerName = failed.runnerId === null ? undefined : yield* runnerNameIn(tx, failed.runnerId)
    const restricted = yield* restrictedIn(tx, run, subjects)

    return {
      hostCause: failed.hostCause,
      ...(failed.runnerId === null ? undefined : { runnerId: failed.runnerId }),
      ...(runnerName === undefined ? undefined : { runnerName }),
      ...(restricted ? { restricted: true as const } : undefined)
    }
  })

/**
 * The cause on its Runner's host that failed the Run, with that Runner, as it reported it: of its program, else of the
 * Step that failed it, else of the Child Run that Step called, followed down.
 */
const hostFailureIn = (tx: Transaction, runId: string): Effect.Effect<HostFailed | undefined, Error> =>
  Effect.gen(function* () {
    const program = yield* programHostFailureIn(tx, runId)

    if (program !== undefined) return program

    const record = yield* readRunFailure(tx, runId)
    const step = record === undefined ? undefined : failedDeferredName(record)

    if (step === undefined) return undefined

    const own = yield* stepHostFailureIn(tx, runId, step)

    if (own !== undefined) return own

    const child = yield* failedChildIn(tx, runId, step)

    return child === undefined ? undefined : yield* hostFailureIn(tx, child.id)
  })

/** What a failed Run's `run.failed` says of the Runner host that failed it; nothing when none did. */
export const failedHostFactsIn = (tx: Transaction, run: RunRow, subjects: Subjects) =>
  Effect.flatMap(hostFailureIn(tx, run.id), failed => hostFacts(tx, run, subjects, failed))

/** How a Child Run that fails its parent's call Step ends. */
const unsettledChild = ['failed', 'canceled', 'expired'] as const

/** The Child Run whose end failed the call Step `deferredName` of the Run `runId`, if one did. */
const failedChildIn = (tx: Transaction, runId: string, deferredName: string) =>
  Effect.map(
    tx
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.parentRunId, runId),
          eq(runs.parentDeferredName, deferredName),
          inArray(runs.status, unsettledChild)
        )
      )
      .orderBy(desc(runs.completedAt), desc(runs.id))
      .limit(1),
    ([child]) => child
  )

/**
 * What a failed Run's Event says failed it: the Child Run of the call Step that failed it, when a call did, with the
 * error class that failed it, followed down through Child Runs that failed on their own Child, and that Child Run's
 * failure summary, or else the Run's own.
 */
export const runFailureCauseIn = (
  tx: Transaction,
  run: RunRow,
  failed: { readonly stepKind: string; readonly step?: string }
): Effect.Effect<
  { readonly failedChildRunId?: string; readonly failedChildErrorClass?: string; readonly failureSummary?: string },
  Error
> =>
  Effect.gen(function* () {
    const child =
      failed.stepKind === 'call' && failed.step !== undefined
        ? yield* failedChildIn(tx, run.id, `call/${failed.step}`)
        : undefined

    const summary = child?.failureSummary ?? run.failureSummary
    const childErrorClass = child === undefined ? undefined : yield* failedChildErrorClassIn(tx, child)

    return {
      ...(child === undefined ? undefined : { failedChildRunId: child.id }),
      ...(childErrorClass === undefined ? undefined : { failedChildErrorClass: childErrorClass }),
      ...(summary === null ? undefined : { failureSummary: safeFailureSummary(summary) })
    }
  })

/** The error class that failed a Child Run, or the one below it when it failed on its own Child. */
const failedChildErrorClassIn = (tx: Transaction, child: RunRow) =>
  Effect.gen(function* () {
    const record = yield* readRunFailure(tx, child.id)

    if (record === undefined) return undefined
    const failed = runFailureStep(record)

    if (failed.errorClass !== 'ChildFailed') return failed.errorClass

    return (yield* runFailureCauseIn(tx, child, failed)).failedChildErrorClass ?? failed.errorClass
  })

/**
 * Records `run.failed` for a Run, or Child Run, that just ended failed; with the cause on its Runner's host, if it
 * failed on one, and that Runner.
 */
export const runFailedIn = (tx: Transaction, run: RunRow) =>
  run.status !== 'failed'
    ? Effect.void
    : recordFor(tx, run, subjects =>
        Effect.gen(function* () {
          const record = yield* readRunFailure(tx, run.id)
          const failed = record === undefined ? { stepKind: 'none', errorClass: 'unknown' } : runFailureStep(record)

          const at = run.completedAt ?? run.updatedAt
          const changeRequestId = yield* openChangeRequestOf(tx, run)

          return runEvent(run, {
            eventType: runFailedEvent,
            at,
            // A resumed Run that fails again fails anew.
            occurrence: String(at.getTime()),
            subjects,
            data: {
              runId: run.id,
              loop: run.loopId,
              ...(run.taskId === null ? undefined : { taskId: run.taskId }),
              ...(run.purpose === null ? undefined : { purpose: run.purpose }),
              ...(run.parentRunId === null ? undefined : { parentRunId: run.parentRunId }),
              ...(changeRequestId === undefined ? undefined : { changeRequestId }),
              attempt: run.attempt,
              ...(run.retriedByRunId === null ? undefined : { retriedByRunId: run.retriedByRunId }),
              ...failed,
              ...(yield* failedHostFactsIn(tx, run, subjects)),
              ...(yield* runFailureCauseIn(tx, run, failed)),
              ...subjects
            }
          })
        })
      )

/** The longest `reason` a `run.partial` carries. */
const partialReasonMaxLength = 500

const laterAttempts = alias(stepAttempts, 'later_attempts')

const earlierAttempts = alias(stepAttempts, 'earlier_attempts')

/** The Steps of the Run whose latest attempt failed, as `missingParts` reads them. */
export const failedStepsOf = (tx: Transaction, run: RunRow) => {
  const settledAt = run.completedAt ?? run.updatedAt

  return tx
    .select({
      step: stepAttempts.deferredName,
      failure: stepAttempts.failureSummary,
      completedAt: stepAttempts.completedAt,
      hostCause: workUnits.hostCause,
      runnerId: workUnits.hostRunnerId
    })
    .from(stepAttempts)
    .leftJoin(workUnits, eq(workUnits.id, stepAttempts.id))
    .where(
      and(
        eq(stepAttempts.runId, run.id),
        isNotNull(stepAttempts.deferredName),
        not(unstartedJudge),
        not(classifierAttempt),
        eq(stepAttempts.status, 'failed'),
        sql`not exists (select 1 from ${stepAttempts} as ${sql.identifier('later_attempts')} where ${laterAttempts.runId} = ${stepAttempts.runId} and ${laterAttempts.stepKey} = ${stepAttempts.stepKey} and ${laterAttempts.deferredName} is not null and (${laterAttempts.createdAt}, ${laterAttempts.attempt}) > (${stepAttempts.createdAt}, ${stepAttempts.attempt}))`,
        sql`exists (select 1 from ${stepAttempts} as ${sql.identifier('earlier_attempts')} where ${earlierAttempts.runId} = ${stepAttempts.runId} and ${earlierAttempts.stepKey} = ${stepAttempts.stepKey} and ${earlierAttempts.deferredName} is not null and ${earlierAttempts.createdAt} < ${settledAt})`
      )
    )
    .orderBy(asc(stepAttempts.createdAt))
}

/** What the current Runs below the Run report left unsettled, nearest first, as its Run page reads them. */
const unsettledBelowOf = (tx: Transaction, run: RunRow) =>
  Effect.map(
    tx.execute<{ readonly output: JsonValue }>(
      sql`${currentRunsBelow(parent => sql`${parent} = ${run.id}`, undefined)} select below.output_json as output from below join ${runs} on ${runs.id} = below.id where below.output_json @? ${reportsUnsettled} order by below.depth, ${runs.createdAt}, ${runs.id}`
    ),
    reported => reported.rows.flatMap(({ output }) => reportedUnsettled(output) ?? [])
  )

/**
 * Why a completed Run reads partial: what it and the Runs below it left unsettled, its Child Runs that did not
 * complete, its Steps that failed, its failed checks.
 */
const partialReasonOf = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    const unsettled = reportedUnsettled(run.outputJson) ?? []
    const below = yield* unsettledBelowOf(tx, run)
    const failedSteps = yield* failedStepsOf(tx, run)

    const children = yield* tx
      .select({ name: runs.parentDeferredName, loop: runs.loopId, status: runs.status, failure: runs.failureSummary })
      .from(runs)
      .where(and(eq(runs.parentRunId, run.id), ne(runs.status, 'completed')))
      .orderBy(asc(runs.createdAt))

    const checks = yield* tx
      .select({ step: runVerifications.step })
      .from(runVerifications)
      .where(and(eq(runVerifications.runId, run.id), failedCheck))
      .orderBy(asc(runVerifications.createdAt))

    const parts = [
      ...unsettled,
      ...below,
      ...children.map(
        child =>
          `${(child.name ?? child.loop).replace(/^call\//, '')} ${child.status}${child.failure === null ? '' : `: ${child.failure}`}`
      ),
      ...failedSteps.map(step => `${step.step} failed${step.failure === null ? '' : `: ${step.failure}`}`),
      ...checks.map(check => `${check.step} failed`)
    ]

    const reason = (parts.length === 0 ? 'It left work unfinished' : parts.join('; ')).replace(/\s+/g, ' ').trim()

    return reason.length <= partialReasonMaxLength
      ? reason
      : `${reason.slice(0, partialReasonMaxLength - 1).trimEnd()}…`
  })

/**
 * The cause on a Runner's host that left a completed Run partial: of the newest of its failed Steps and checks, or, when
 * none failed, of the newest of its Child Runs that failed or ended partial.
 */
const partialHostFailureIn = (tx: Transaction, run: RunRow): Effect.Effect<HostFailed | undefined, Error> =>
  Effect.gen(function* () {
    const checks = yield* tx
      .select({
        completedAt: runVerifications.completedAt,
        hostCause: workUnits.hostCause,
        runnerId: workUnits.hostRunnerId
      })
      .from(runVerifications)
      .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
      .where(and(eq(runVerifications.runId, run.id), failedCheck))

    const own = [...(yield* failedStepsOf(tx, run)), ...checks].sort(
      (one, other) => (other.completedAt?.getTime() ?? 0) - (one.completedAt?.getTime() ?? 0)
    )

    if (own.length > 0) return hostFailedOf(own)

    const children = yield* tx
      .select()
      .from(runs)
      .where(and(eq(runs.parentRunId, run.id), inArray(runs.status, ['failed', 'completed'])))
      .orderBy(desc(runs.completedAt), desc(runs.id))

    for (const child of children) {
      if (child.status === 'failed') return yield* hostFailureIn(tx, child.id)

      if (yield* readsPartial(tx, child)) return yield* partialHostFailureIn(tx, child)
    }

    return undefined
  })

/** The purposes of the Task's other Runs, such as a Conductor a PM started for it. */
const taskRunPurposesOf = (tx: Transaction, run: RunRow) =>
  run.taskId === null
    ? Effect.succeed([])
    : Effect.map(
        tx
          .selectDistinct({ purpose: runs.purpose })
          .from(runs)
          .where(and(eq(runs.taskId, run.taskId), ne(runs.id, run.id), isNotNull(runs.purpose))),
        rows => rows.flatMap(row => (row.purpose === null ? [] : [row.purpose])).sort()
      )

/**
 * Records `run.partial` for a Run, or Child Run with its parent, that just completed partial, with why, the ChangeRequest it left open,
 * the purposes of its Task's other Runs and the cause on its Runner's host, if one left it so.
 */
export const runPartialIn = (tx: Transaction, run: RunRow) =>
  run.status !== 'completed'
    ? Effect.void
    : Effect.gen(function* () {
        if (!(yield* readsPartial(tx, run))) return

        yield* recordFor(tx, run, subjects =>
          Effect.gen(function* () {
            const reason = yield* partialReasonOf(tx, run)
            const changeRequestId = yield* openChangeRequestOf(tx, run)
            const taskRunPurposes = yield* taskRunPurposesOf(tx, run)
            const at = run.completedAt ?? run.updatedAt

            return runEvent(run, {
              eventType: runPartialEvent,
              at,
              occurrence: String(at.getTime()),
              subjects,
              data: {
                runId: run.id,
                loop: run.loopId,
                ...(run.taskId === null ? undefined : { taskId: run.taskId }),
                ...(run.purpose === null ? undefined : { purpose: run.purpose }),
                ...(run.parentRunId === null ? undefined : { parentRunId: run.parentRunId }),
                attempt: run.attempt,
                ...(run.retriedByRunId === null ? undefined : { retriedByRunId: run.retriedByRunId }),
                ...(changeRequestId === undefined ? undefined : { changeRequestId }),
                ...(taskRunPurposes.length === 0 ? undefined : { taskRunPurposes }),
                reason,
                ...(yield* hostFacts(tx, run, subjects, yield* partialHostFailureIn(tx, run))),
                ...subjects
              }
            })
          })
        )
      })

/** Records `run.question_asked` for a Question that opened in a Run. */
export const runQuestionAskedIn = (
  tx: Transaction,
  run: RunRow,
  question: {
    readonly id: string
    readonly name: string
    readonly humanOnly: boolean
    readonly at: Date
    /** The Child Run that got the PM's turn on it only later, once its Mission had a PM again. */
    readonly reopenedFor?: string
    /** Set when a Mission PM handed the Question on to its Vision PM, opening the Vision PM's turn. */
    readonly handedOnTo?: 'vision'
  }
) =>
  recordFor(tx, run, subjects =>
    Effect.succeed(
      runEvent(run, {
        eventType: runQuestionAskedEvent,
        at: question.at,
        occurrence:
          question.handedOnTo !== undefined
            ? `${question.id}:${question.handedOnTo}:${question.at.getTime()}`
            : question.reopenedFor === undefined
              ? question.id
              : `${question.id}:${question.reopenedFor}:${question.at.getTime()}`,
        subjects,
        data: {
          runId: run.id,
          loop: run.loopId,
          questionId: question.id,
          name: question.name,
          humanOnly: question.humanOnly,
          ...(question.reopenedFor === undefined ? undefined : { reopened: true }),
          ...(question.handedOnTo === undefined ? undefined : { handedOnTo: question.handedOnTo }),
          ...subjects
        }
      })
    )
  )

/** How a Question `openQuestion` opened ended: a person, the PM or full auto answered it, its default was taken, its unanswered rule applied, or its Run ended. */
export type QuestionSettlement =
  | {
      readonly status: 'answered' | 'defaulted'
      readonly answer: string
      /** Set when `answer` is the id of an option drafted in the conversation. */
      readonly drafted?: DraftedAnswer
      readonly by: 'person' | 'default' | 'auto' | 'unanswered' | 'pm'
      /** The Kitman Feedback a person's `Send` sent, for the preparing Loop to link. */
      readonly feedbackId?: string
    }
  | { readonly status: 'no_longer_needed'; readonly closedBecause: QuestionClosedReason }

/** A Question of the Run something happened to, by the name it was asked with, and the Mission a PM's Question names. */
type QuestionOccurrence = {
  readonly id: string
  readonly name: string
  readonly at: Date
  readonly missionId: string | null
}

/** Records `question.settled` for a Question `openQuestion` opened. */
export const questionSettledIn = (
  tx: Transaction,
  run: RunRow,
  question: QuestionOccurrence,
  settlement: QuestionSettlement
) =>
  recordForAskerIn(tx, run, question, {
    eventType: questionSettledEvent,
    occurrence: question.id,
    data: { ...settlement }
  })

export const questionRepliedIn = (
  tx: Transaction,
  run: RunRow,
  question: QuestionOccurrence,
  reply: { readonly messageId: string; readonly words: string; readonly userId: string }
) => recordForAskerIn(tx, run, question, { eventType: questionRepliedEvent, occurrence: reply.messageId, data: reply })

/** Records `proposal.replied` correlated by the PM Run that authored the Proposal (and its Vision). */
export const proposalRepliedIn = (
  tx: Transaction,
  run: RunRow,
  proposal: {
    readonly id: string
    readonly title: string
    readonly visionId: string | null
    readonly at: Date
  },
  reply: { readonly commentId: string; readonly words: string; readonly userId: string }
) =>
  Effect.gen(function* () {
    const subjects: Subjects = proposal.visionId === null ? {} : { visionId: proposal.visionId }

    const event = runEvent(run, {
      eventType: proposalRepliedEvent,
      at: proposal.at,
      occurrence: reply.commentId,
      subjects,
      data: {
        proposalId: proposal.id,
        runId: run.id,
        title: proposal.title,
        ...(proposal.visionId === null ? undefined : { visionId: proposal.visionId }),
        ...reply
      }
    })

    yield* intakeIn(
      tx,
      yield* storeEventIn(tx, {
        ...event,
        correlation: {
          runId: run.id,
          ...(proposal.visionId === null ? undefined : { visionId: proposal.visionId })
        }
      })
    )
  })

/**
 * Records an Event about a Question, correlated by the Run that asked it, and by the Mission a PM's Question names, or
 * else the one that Run drives as that Mission's pm-mission Child Run, so the reads that wake a PM for its Mission's
 * Events see it.
 */
const recordForAskerIn = (
  tx: Transaction,
  run: RunRow,
  question: QuestionOccurrence,
  of: { readonly eventType: string; readonly occurrence: string; readonly data: JsonObject }
) =>
  Effect.gen(function* () {
    const event = runEvent(run, {
      eventType: of.eventType,
      at: question.at,
      occurrence: of.occurrence,
      subjects: {},
      data: { questionId: question.id, runId: run.id, name: question.name, ...of.data }
    })

    const [driven] =
      question.missionId === null
        ? yield* tx
            .select({ missionId: missions.id })
            .from(missions)
            .where(and(eq(missions.pmChildRunId, run.id), eq(missions.workspaceId, run.workspaceId)))
            .limit(1)
        : [{ missionId: question.missionId }]

    yield* intakeIn(
      tx,
      yield* storeEventIn(tx, {
        ...event,
        correlation: { runId: run.id, ...(driven === undefined ? undefined : { missionId: driven.missionId }) }
      })
    )
  })

const terminalStatuses: readonly string[] = ['completed', 'failed', 'canceled', 'expired']

/** The largest Output, as JSON, a `run.settled` carries; a larger one is left out and flagged. */
const settledOutputMaxBytes = 64 * 1024

/** The Step of its parent a Child Run was started by, from the deferred its parent named it by. */
const parentStepOf = (deferredName: string | null) =>
  deferredName === null ? undefined : deferredName.slice(deferredName.indexOf('/') + 1)

const settledOutput = (output: RunRow['outputJson']) => {
  if (output === null) return undefined

  return new TextEncoder().encode(encodeJsonStringSync(output)).length <= settledOutputMaxBytes
    ? { output }
    : { outputTooLarge: true }
}

/** Whether the newest attempt of the Run's agent Step `deferredName` ended as its Runner stopped responding. */
const lostItsRunnerIn = (tx: Transaction, runId: string, deferredName: string) =>
  Effect.gen(function* () {
    const [newest] = yield* tx
      .select({ lossId: runnerLosses.id })
      .from(stepAttempts)
      // An attempt goes on after a loss of its Environment, so only a loss that ended it counts.
      .leftJoin(
        runnerLosses,
        and(eq(runnerLosses.workUnitId, stepAttempts.id), eq(runnerLosses.lostAt, stepAttempts.completedAt))
      )
      .where(and(eq(stepAttempts.runId, runId), eq(stepAttempts.deferredName, deferredName)))
      .orderBy(desc(stepAttempts.attempt))
      .limit(1)

    return newest !== undefined && newest.lossId !== null
  })

/**
 * The error class that failed the Run: the one its Loop failed with, or the failed Step's when the Loop only passed
 * that Step's failure on.
 */
const failureCodeIn = (tx: Transaction, run: RunRow, record: RunFailureRecord) =>
  Effect.gen(function* () {
    const own = cataloguedErrorClass(programErrorClass(run.failureSummary ?? '') ?? '')

    if (own !== 'unknown' && own !== 'StepFailed') return own

    const step = failedDeferredName(record)

    if (step !== undefined && (yield* lostItsRunnerIn(tx, run.id, step))) return 'RunnerStopped'

    return runFailureStep(record).errorClass
  })

/** What a settled Run's `run.settled` and `runResult` say of how it ended. */
export const settledResultOf = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    const record = run.status === 'failed' ? yield* readRunFailure(tx, run.id) : undefined
    const failureCode = record === undefined ? undefined : yield* failureCodeIn(tx, run, record)

    const failure = {
      ...(run.failureSummary === null ? undefined : { summary: run.failureSummary }),
      ...(failureCode === undefined ? undefined : { code: failureCode })
    }

    return {
      ...settledOutput(run.outputJson),
      ...(run.status === 'completed' || Object.keys(failure).length === 0 ? undefined : { failure })
    }
  })

/**
 * Records `run.settled` for a Run that just reached a terminal status, in the transaction of that transition,
 * correlated by its id and by its parent, or by the Run that started it with `startRun`. Each terminal transition
 * records one. A Conductor Run that merged a Mission's work into the default branch records `mission.land_merged` too.
 */
export const runSettledEventIn = (tx: Transaction, run: RunRow) =>
  !terminalStatuses.includes(run.status)
    ? Effect.void
    : Effect.gen(function* () {
        yield* pmRunEndedIn(tx, run)

        const at = run.completedAt ?? run.updatedAt
        const step = parentStepOf(run.parentDeferredName)

        const related = {
          ...(run.parentRunId === null ? undefined : { parentRunId: run.parentRunId }),
          ...(run.startedByRunId === null ? undefined : { startedByRunId: run.startedByRunId })
        }

        const event = runEvent(run, {
          eventType: runSettledEvent,
          at,
          // A resumed Run that settles again settles anew.
          occurrence: String(at.getTime()),
          subjects: {},
          data: {
            runId: run.id,
            ...related,
            loop: run.loopId,
            status: run.status,
            ...(step === undefined ? undefined : { step }),
            ...(yield* settledResultOf(tx, run))
          }
        })

        yield* intakeIn(tx, yield* storeEventIn(tx, { ...event, correlation: { runId: run.id, ...related } }))
        yield* missionLandMergedIn(tx, run)
        yield* branchSyncEndedIn(tx, run)
      })
