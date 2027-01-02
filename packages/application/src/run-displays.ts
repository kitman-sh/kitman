import {
  projectRunStatus,
  reportedUnsettled,
  runDisplay,
  runDisplaySince,
  tokensSpent,
  tokenTotal,
  type AttemptTokens,
  type Question,
  type QuestionBelow,
  type Run,
  type RunDisplay,
  type RunProjectedStatus,
  type AgentEffort,
  type HarnessWayIn,
  type RunnerExecutionBackend,
  type SkippedChoice,
  type StepFallback,
  type SlotWait,
  safeFailureSummary,
  slotPlaces,
  waitsOnlyForSlot
} from '@kitman/core'
import {
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  questions,
  stepAttempts,
  workUnits,
  type ProgramStepLaunch
} from '@kitman/db'
import type * as RuntimeType from '@kitman/core/runtime-type'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { and, asc, count, eq, gt, inArray, isNotNull, isNull, not, or, sql } from 'drizzle-orm'
import { toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import type { KitmanDb } from './db'
import type { Transaction } from './program-journal'
import type { ProgramRunStore } from './program-run.store'
import { questionFromRow, runFromRow } from './run.service'
import { firstPassedOver, placedStepChoices } from './program-run/quota-wait'
import {
  attemptRanAgent,
  classifierAttempt,
  currentRunsBelow,
  experimentSideAttempt,
  failedCheck,
  inRunsBelow,
  reportsUnsettled,
  unstartedJudge
} from './runs-below'
import { attachedToWorkspace } from './runner-eligibility'
import { ownDisplayKind, programClaimed } from './run-display-record'
import { eligiblePresences, onlineRunnersIn, onlineRunnersOf, runnerPresencesIn, servesRun } from './runner-fit'
import { liveReplica } from './runner-presence'

/** What reads what Runs wait on, as `ProgramRunStore` does. */
export type RunWaits = Pick<ProgramRunStore['Service'], 'waitingOf'>

/** Whether a personal Runner of `ownerUserId` that `offeredVerification` offers a found deploy, or command, is online. */
export const personalDeployRunnerOnline = (
  db: KitmanDb['Service'] | Transaction,
  input: {
    readonly workspaceId: string
    readonly ownerUserId: string
    readonly capability?: 'deploy' | 'command'
    readonly now: Date
  }
) =>
  Effect.map(
    db
      .select({ id: runners.id })
      .from(runners)
      .innerJoin(runnerReplicas, eq(runnerReplicas.runnerId, runners.id))
      .where(
        and(
          or(eq(runners.workspaceId, input.workspaceId), attachedToWorkspace(db, input.workspaceId)),
          eq(runners.scopeKind, 'personal'),
          eq(runners.ownerUserId, input.ownerUserId),
          eq(runners.status, 'active'),
          isNull(runners.role),
          sql`(${runners.capabilitiesJson}->>${input.capability ?? 'deploy'})::boolean IS TRUE`,
          sql`(${runners.capabilitiesJson}->>'profile')::boolean IS TRUE`,
          liveReplica(input.now)
        )
      )
      .limit(1),
    rows => rows.length > 0
  )

/** Whether one of `runnerIds` is online. */
export const anyRunnerOnline = (db: KitmanDb['Service'] | Transaction, runnerIds: readonly string[], now: Date) =>
  Effect.map(
    db
      .select({ id: runners.id })
      .from(runners)
      .innerJoin(runnerReplicas, eq(runnerReplicas.runnerId, runners.id))
      .where(and(inArray(runners.id, [...runnerIds]), eq(runners.status, 'active'), liveReplica(now)))
      .limit(1),
    rows => rows.length > 0
  )

/** Whether an online Runner serves the Run's Team, or Runs in no Team when it has none, for its requester. */
export const eligibleRunnerOnline = (
  db: KitmanDb['Service'] | Transaction,
  run: { readonly workspaceId: string; readonly teamId: string | null; readonly triggerJson: Run['trigger'] },
  now: Date
) =>
  Effect.map(
    onlineRunnersOf(db, {
      workspaceId: run.workspaceId,
      teamIds: run.teamId === null ? [] : [run.teamId],
      now
    }),
    online => servesRun(online, { teamId: run.teamId, requestedByUserId: run.triggerJson.metadata?.requestedByUserId })
  )

/** What a Run's overview shows of its attempts; their briefs and launches are many KB each and it reads neither. */
export const shownAttemptColumns = {
  id: stepAttempts.id,
  stepKey: stepAttempts.stepKey,
  attempt: stepAttempts.attempt,
  status: stepAttempts.status,
  failureSummary: stepAttempts.failureSummary,
  submittedOutputJson: stepAttempts.submittedOutputJson,
  revision: stepAttempts.revision,
  createdAt: stepAttempts.createdAt,
  completedAt: stepAttempts.completedAt,
  tokensReported: stepAttempts.tokensReported,
  inputTokens: stepAttempts.inputTokens,
  outputTokens: stepAttempts.outputTokens,
  cachedTokens: stepAttempts.cachedTokens
}

/** The model the attempt's Harness ran, as its session named it, else the one its launch named. */
const ranModel = sql<
  string | null
>`coalesce(${stepAttempts.launchJson}->>'ranModel', ${stepAttempts.launchJson}->>'model')`

/** Also what each attempt launched on; before its start a launch holds only its Agent's first choice. */
export const launchedAttemptColumns = {
  ...shownAttemptColumns,
  harness: sql<
    string | null
  >`CASE WHEN ${stepAttempts.startedAt} IS NOT NULL THEN ${stepAttempts.launchJson}->>'harness' END`,
  model: sql<string | null>`CASE WHEN ${stepAttempts.startedAt} IS NOT NULL THEN ${ranModel} END`
}

type ShownAttempt = {
  readonly [Column in keyof typeof shownAttemptColumns]: (typeof stepAttempts.$inferSelect)[Column]
} & { readonly harness?: string | null; readonly model?: string | null }

/**
 * What an attempt ran an agent on, and why the claim passed over the Agent's first choice when it took a later one. A
 * claim from before Kitman recorded the choice it took leaves what it chose from, to tell its first choice from.
 */
export const launchedColumns = {
  startedAt: stepAttempts.startedAt,
  ranAgent: attemptRanAgent,
  ranHarness: sql<string | null>`${stepAttempts.launchJson}->>'harness'`,
  ranModel,
  ranEffort: sql<AgentEffort | null>`${stepAttempts.launchJson}->>'effort'`,
  ranIn: sql<RunnerExecutionBackend | null>`${stepAttempts.launchJson}->>'ranIn'`,
  /** Only of `vm`: a claim chooses it before its Runner says what the Harness runs in. */
  wayIn: sql<HarnessWayIn | null>`CASE WHEN ${stepAttempts.launchJson}->>'ranIn' = 'vm' THEN ${stepAttempts.launchJson}->>'wayIn' END`,
  firstPassedOver: sql<SkippedChoice | null>`${stepAttempts.launchJson}->'firstPassedOver'`,
  unplacedClaim: sql<UnplacedClaim | null>`case when not ${stepAttempts.launchJson} ? 'launchedChoice' then jsonb_strip_nulls(jsonb_build_object('choices', ${stepAttempts.launchJson}->'choices', 'skipped', ${stepAttempts.launchJson}->'skipped', 'failedToStart', ${stepAttempts.launchJson}->'failedToStart', 'cannotServe', ${stepAttempts.launchJson}->'cannotServe')) end`
}

type UnplacedClaim = Pick<ProgramStepLaunch, 'choices' | 'skipped' | 'failedToStart' | 'cannotServe'>

/** Why the claim passed over the Agent's first choice, read again from what it chose from when it recorded none. */
const firstChoiceOf = (attempt: LaunchedAttempt) => {
  if (attempt.unplacedClaim === null) return attempt.firstPassedOver ?? undefined

  const claim = attempt.unplacedClaim

  return firstPassedOver(claim, placedStepChoices(claim), claim.skipped ?? []).firstPassedOver
}

type LaunchedAttempt = {
  readonly startedAt: Date | null
  readonly ranAgent: boolean
  readonly ranHarness: string | null
  readonly ranModel: string | null
  readonly ranEffort: AgentEffort | null
  readonly firstPassedOver: SkippedChoice | null
  readonly unplacedClaim: UnplacedClaim | null
}

/** The fallback the latest attempt whose Harness started ran on; a claim alone is no sign that it did. */
export const stepFallback = (attempts: readonly LaunchedAttempt[]): StepFallback | undefined => {
  const launched = attempts.findLast(attempt => attempt.startedAt !== null && attempt.ranAgent)
  const firstChoice = launched === undefined ? undefined : firstChoiceOf(launched)

  return launched === undefined || launched.ranHarness === null || firstChoice === undefined
    ? undefined
    : {
        harness: launched.ranHarness,
        ...(launched.ranModel === null ? undefined : { model: launched.ranModel }),
        ...(launched.ranEffort === null ? undefined : { effort: launched.ranEffort }),
        firstChoice
      }
}

const attemptTokens = (attempt: ShownAttempt): AttemptTokens | undefined =>
  attempt.tokensReported === null
    ? undefined
    : attempt.tokensReported
      ? { input: attempt.inputTokens ?? 0, output: attempt.outputTokens ?? 0, cached: attempt.cachedTokens ?? 0 }
      : 'none'

/** Read beside `shownAttemptColumns` for `unstartedJudgesOf`. */
export const unstartedJudgeColumns = { unstartedJudge }

/** Read beside `shownAttemptColumns` for `classifierStepsOf`. */
export const classifierAttemptColumns = { classifierAttempt }

/** The judge Steps whose latest of these attempts never ran its agent, as `runDisplay` reads `unstartedJudges`. */
export const unstartedJudgesOf = (
  attempts: readonly { readonly stepKey: string; readonly unstartedJudge: boolean }[]
) =>
  [...new Map(attempts.map(attempt => [attempt.stepKey, attempt.unstartedJudge])).entries()].flatMap(
    ([stepKey, unstarted]) => (unstarted ? [stepKey] : [])
  )

/** The background Classifier Steps among these attempts, as `runDisplay` reads `classifierSteps`. */
export const classifierStepsOf = (
  attempts: readonly { readonly stepKey: string; readonly classifierAttempt: boolean }[]
) =>
  [...new Map(attempts.map(attempt => [attempt.stepKey, attempt.classifierAttempt])).entries()].flatMap(
    ([stepKey, isClassifier]) => (isClassifier ? [stepKey] : [])
  )

export const stepsOf = <Attempt extends ShownAttempt>(
  attempts: readonly Attempt[],
  fallbackOf: (tries: readonly Attempt[]) => StepFallback | undefined = () => undefined
) => {
  const byStep = new Map<string, Attempt[]>()

  for (const attempt of attempts) {
    const tries = byStep.get(attempt.stepKey)

    if (tries === undefined) byStep.set(attempt.stepKey, [attempt])
    else tries.push(attempt)
  }

  return [...byStep].flatMap(([name, tries]) => {
    const [first] = tries
    const latest = tries.at(-1)

    if (first === undefined || latest === undefined) return []

    const spent = tries.map(attemptTokens)
    const tokens = tokensSpent(spent)
    const fallback = fallbackOf(tries)

    return [
      {
        name,
        status: latest.status,
        ...(tokens === undefined ? undefined : { tokens }),
        ...(fallback === undefined ? undefined : { fallback }),
        startedAt: first.createdAt.toISOString(),
        ...(latest.completedAt === null ? undefined : { completedAt: latest.completedAt.toISOString() }),
        ...(latest.submittedOutputJson === null ? undefined : { output: latest.submittedOutputJson }),
        attempts: tries.map((attempt, index) => ({
          id: attempt.id,
          attempt: attempt.attempt,
          status: attempt.status,
          ...(attempt.failureSummary === null
            ? undefined
            : { failureSummary: safeFailureSummary(attempt.failureSummary) }),
          ...(attempt.submittedOutputJson === null ? undefined : { output: attempt.submittedOutputJson }),
          ...(attempt.revision === null ? undefined : { revision: attempt.revision }),
          ...(attempt.harness == null ? undefined : { harness: attempt.harness }),
          ...(attempt.model == null ? undefined : { model: attempt.model }),
          ...(spent[index] === undefined ? undefined : { tokens: spent[index] })
        }))
      }
    ]
  })
}

/**
 * The Child Runs at any depth below a Run the reader may read, reached through such Runs, oldest first, with what their
 * agent Steps reported spending. One statement, so no Run's tokens are read after the check that shows it.
 */
export const runsBelow = (db: KitmanDb['Service'], runId: string) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const below = yield* db
      .select({
        id: runs.id,
        parentRunId: runs.parentRunId,
        reports: count(stepAttempts.id),
        // As text: a sum can pass what a JS number holds exactly.
        input: sql<string>`coalesce(sum(${stepAttempts.inputTokens}), 0)::text`,
        output: sql<string>`coalesce(sum(${stepAttempts.outputTokens}), 0)::text`,
        cached: sql<string>`coalesce(sum(${stepAttempts.cachedTokens}), 0)::text`
      })
      .from(runs)
      .leftJoin(
        stepAttempts,
        and(
          eq(stepAttempts.runId, runs.id),
          isNotNull(stepAttempts.deferredName),
          not(experimentSideAttempt),
          eq(stepAttempts.tokensReported, true)
        )
      )
      .where(inRunsBelow([runId], readableRun(reader)))
      .groupBy(runs.id)
      .orderBy(asc(runs.createdAt), asc(runs.id))

    return {
      runs: below.map(run => ({ runId: run.id, parentRunId: run.parentRunId ?? runId })),
      tokens: tokenTotal(
        below.map(run => (run.reports === 0 ? undefined : { input: run.input, output: run.output, cached: run.cached }))
      )
    }
  })

/**
 * What each Child Run of these Runs the reader may read reports left open, with what the Runs below it report, reached
 * through such Runs, by the Child Run's id. A Child Run a later one superseded reports nothing, nor do the Runs below
 * it; `displayFacts` in run-list.ts agrees.
 */
export const unsettledBelow = (db: KitmanDb['Service'], runIds: readonly string[]) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader
    const reported = new Map<string, string[]>()

    if (runIds.length === 0) return reported

    const reporting = yield* db.execute<{ readonly child: string; readonly output: RuntimeType.JsonValue }>(
      sql`${currentRunsBelow(parent => inArray(parent, [...runIds]), reader)} select below.child, below.output_json as output from below join ${runs} on ${runs.id} = below.id where below.output_json @? ${reportsUnsettled} order by below.depth, ${runs.createdAt}, ${runs.id}`
    )

    for (const { child, output } of reporting.rows) {
      const items = reported.get(child)
      const unsettled = reportedUnsettled(output) ?? []

      if (items === undefined) reported.set(child, [...unsettled])
      else for (const item of unsettled) items.push(item)
    }

    return reported
  })

/** A Question a Run below asks, before a read adds what it holds. */
type AskedBelow = Pick<QuestionBelow, 'name'> & { readonly question: Question }

const working: readonly Run['status'][] = ['pending', 'running', 'blocked']

/**
 * The open Questions of the unsettled Runs below these the reader may read, reached through such Runs, oldest first,
 * by the Run they are below. `displayFacts` in run-list.ts reads the same. One statement, so no Question is read after
 * the check that shows it.
 */
export const questionsBelow = (db: KitmanDb['Service'] | Transaction, runIds: readonly string[]) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const reached = yield* db
      .select({
        id: runs.id,
        parentRunId: runs.parentRunId,
        deferredName: runs.parentDeferredName,
        loopId: runs.loopId,
        question: questions
      })
      .from(runs)
      .leftJoin(questions, and(eq(questions.runId, runs.id), eq(questions.status, 'open')))
      .where(inRunsBelow(runIds, and(inArray(runs.status, working), readableRun(reader))))
      .orderBy(asc(questions.createdAt), asc(questions.id))

    const runOf = new Map(reached.map(run => [run.id, run]))
    const asked = new Map<string, AskedBelow[]>(runIds.map(id => [id, []]))

    for (const { id, question } of reached) {
      if (question === null) continue

      const names: string[] = []

      for (let run = runOf.get(id); run !== undefined; run = runOf.get(run.parentRunId ?? '')) {
        names.unshift(run.deferredName === null ? run.loopId : run.deferredName.replace(/^call\//, ''))
        asked
          .get(run.parentRunId ?? '')
          ?.push({ name: names.join(' › '), question: questionFromRow(question, reader?.person) })
      }
    }

    return asked
  })

type QuestionTimes = { readonly openedAt: Date | null; readonly closedAt: Date | null }

type BelowTimes = { readonly openedAt?: string; readonly closedAt?: string }

const extreme = (pick: (...of: number[]) => number, ...instants: readonly (Date | null)[]) => {
  const known = instants.flatMap(at => (at === null ? [] : [at.getTime()]))

  return known.length === 0 ? null : toDate(pick(...known))
}

/** What happened below each of these Runs, in the Runs below it the reader may read, that changes its display unwritten. */
const timesBelow = (db: KitmanDb['Service'], runIds: readonly string[]) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const below = yield* rowsFor(runIds, ids =>
      db
        .select({
          id: runs.id,
          parentRunId: runs.parentRunId,
          status: runs.status,
          completedAt: runs.completedAt,
          openedAt:
            sql`min(coalesce(${questions.reopenedAt}, ${questions.createdAt})) filter (where ${questions.status} = 'open')`
              .mapWith(questions.createdAt)
              .as('opened_at'),
          // Full auto answers a Question as it opens, so nobody ever saw it open.
          closedAt:
            sql`max(coalesce(${questions.resolvedAt}, ${runs.completedAt})) filter (where ${questions.id} is not null and ${questions.answerJson} ->> 'byAuto' is null)`
              .mapWith(questions.resolvedAt)
              .as('closed_at')
        })
        .from(runs)
        .leftJoin(questions, eq(questions.runId, runs.id))
        .where(inRunsBelow(ids, readableRun(reader)))
        .groupBy(runs.id)
    )

    const childrenOf = new Map<string, (typeof below)[number][]>()

    for (const run of below)
      if (run.parentRunId !== null) childrenOf.set(run.parentRunId, [...(childrenOf.get(run.parentRunId) ?? []), run])

    const under = (runId: string): QuestionTimes => {
      const each = (childrenOf.get(runId) ?? []).map(child => {
        const deeper = under(child.id)
        const goes = working.includes(child.status)

        return {
          openedAt: goes ? extreme(Math.min, child.openedAt, deeper.openedAt) : null,
          // An open Question below a settled Run is out of reach from when that Run settled.
          closedAt: extreme(
            Math.max,
            child.closedAt,
            deeper.closedAt,
            !goes && (child.openedAt !== null || deeper.openedAt !== null) ? child.completedAt : null
          )
        }
      })

      return {
        openedAt: extreme(Math.min, ...each.map(run => run.openedAt)),
        closedAt: extreme(Math.max, ...each.map(run => run.closedAt))
      }
    }

    return (runId: string): BelowTimes => {
      const { openedAt, closedAt } = under(runId)

      return {
        ...(openedAt === null ? undefined : { openedAt: openedAt.toISOString() }),
        ...(closedAt === null ? undefined : { closedAt: closedAt.toISOString() })
      }
    }
  })

/** These Runs' open Questions, oldest first. One statement checks the reader may read their Runs and reads them. */
export const readableQuestions = (db: KitmanDb['Service'], runIds: readonly string[]) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const open = yield* db
      .select({ question: questions })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .where(and(inArray(questions.runId, [...runIds]), eq(questions.status, 'open'), readableRun(reader)))
      .orderBy(asc(questions.createdAt))

    return open.map(({ question }) => questionFromRow(question, reader?.person))
  })

const idsOf = (shown: readonly Run[], statuses: readonly Run['status'][]) =>
  shown.flatMap(run => (statuses.includes(run.status) ? [run.id] : []))

const rowsFor = <Row, E>(runIds: readonly string[], read: (runIds: readonly string[]) => Effect.Effect<Row[], E>) =>
  runIds.length === 0 ? Effect.succeed<Row[]>([]) : read(runIds)

/**
 * What says whether each of these Runs is held up by Runner slots alone, but for its own `waiting`. A Child Run counts
 * as queued when it, and every running Run below it the reader may read, waits for nothing but a slot; its places are
 * named from it down, such as `review › pin`. `displayFacts` in run-list.ts reads the same.
 */
export const slotWaitsOf = (db: KitmanDb['Service'], store: RunWaits, runIds: readonly string[], now: Date) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const below = yield* rowsFor(runIds, ids =>
      db
        .select({ id: runs.id, parentRunId: runs.parentRunId, deferredName: runs.parentDeferredName })
        .from(runs)
        .where(inRunsBelow(ids, and(eq(runs.status, 'running'), readableRun(reader))))
        .orderBy(asc(runs.createdAt), asc(runs.id))
    )

    const belowIds = below.map(run => run.id)
    const everyId = [...new Set([...runIds, ...belowIds])]

    const { waiting, leased, stepping } = yield* Effect.all(
      {
        waiting: store.waitingOf(belowIds),
        leased: rowsFor(everyId, ids =>
          db
            .selectDistinct({ runId: workUnits.runId })
            .from(workUnits)
            .where(
              and(inArray(workUnits.runId, [...ids]), eq(workUnits.status, 'active'), gt(workUnits.leaseExpiresAt, now))
            )
        ),
        stepping: rowsFor(everyId, ids =>
          db
            .selectDistinct({ runId: stepAttempts.runId })
            .from(stepAttempts)
            .where(
              and(
                inArray(stepAttempts.runId, [...ids]),
                eq(stepAttempts.status, 'running'),
                isNotNull(stepAttempts.deferredName),
                not(experimentSideAttempt)
              )
            )
        )
      },
      { concurrency: 'unbounded' }
    )

    const working = new Set([...leased, ...stepping].map(({ runId }) => runId))

    const slotWaitOf = (runId: string): Required<Pick<SlotWait, 'working' | 'queuedChildren'>> => ({
      working: working.has(runId),
      queuedChildren: new Map(
        below.flatMap(child => {
          if (child.parentRunId !== runId) return []

          const wait = { waiting: waiting.get(child.id) ?? [], ...slotWaitOf(child.id) }
          const name = childName(child.deferredName)

          return waitsOnlyForSlot(wait)
            ? [[child.id, slotPlaces(wait).map(place => ({ ...place, name: `${name} › ${place.name}` }))] as const]
            : []
        })
      )
    })

    return slotWaitOf
  })

const childName = (deferredName: string | null) => (deferredName ?? '').replace(/^call\//, '')

type ShownRun = {
  readonly display: RunDisplay
  readonly projectedStatus: RunProjectedStatus
}

/** What else the reads say of a Run, for a caller that asks. */
type RunFacts = {
  readonly waitsOnlyForSlot: boolean
  /** Of the Run and the Runs below it, while it is unsettled. */
  readonly openQuestions: number
}

/**
 * A paused Run, or a failed program Run with no recorded reason against resuming. `resume` may still refuse one whose
 * branch a later Run took, or whose Task has another Build.
 */
const isResumable = (run: Run, refused: ReadonlySet<string>) =>
  run.loopDigest !== undefined &&
  run.closure === undefined &&
  (run.status === 'failed' ? !refused.has(run.id) : run.pausedAt !== undefined && working.includes(run.status))

/**
 * How each of these Runs shows (ADR-0072, ADR-0144), read for them all at once. Each read covers only the Runs in a
 * status whose display uses it, as `runDisplay` decides.
 */
export const runDisplaysWithSlots = (
  db: KitmanDb['Service'],
  store: RunWaits,
  shown: readonly Run[],
  now: Date
): Effect.Effect<(run: Run) => ShownRun & RunFacts, Error> =>
  Effect.gen(function* () {
    const runIds = shown.map(run => run.id)
    const workingRuns = shown.filter(run => working.includes(run.status))
    const workingIds = idsOf(shown, working)
    const completedIds = idsOf(shown, ['completed'])
    const reader = yield* TeamReader

    const servedWork = workingRuns.map(run => ({ workspaceId: run.workspaceId, teamId: run.teamId ?? null }))

    const {
      attempts,
      asked,
      below,
      children,
      unsettled,
      failedChecks,
      waiting,
      own,
      online,
      presences,
      times,
      slotWaitOf,
      refusingResume
    } = yield* Effect.all(
      {
        attempts: db
          .select({
            runId: stepAttempts.runId,
            ...shownAttemptColumns,
            ...unstartedJudgeColumns,
            ...classifierAttemptColumns
          })
          .from(stepAttempts)
          .where(
            and(inArray(stepAttempts.runId, runIds), isNotNull(stepAttempts.deferredName), not(experimentSideAttempt))
          )
          .orderBy(asc(stepAttempts.createdAt), asc(stepAttempts.attempt)),
        asked: rowsFor(workingIds, ids => readableQuestions(db, ids)),
        below:
          workingIds.length === 0 ? Effect.succeed(new Map<string, QuestionBelow[]>()) : questionsBelow(db, workingIds),
        children: rowsFor(completedIds, ids =>
          db
            .select({
              id: runs.id,
              parentRunId: runs.parentRunId,
              deferredName: runs.parentDeferredName,
              status: runs.status,
              createdAt: runs.createdAt
            })
            .from(runs)
            .where(and(inArray(runs.parentRunId, [...ids]), readableRun(reader)))
            .orderBy(asc(runs.createdAt))
        ),
        unsettled: unsettledBelow(db, completedIds),
        failedChecks: rowsFor(completedIds, ids =>
          db
            .select({ runId: runVerifications.runId, step: runVerifications.step })
            .from(runVerifications)
            .where(and(inArray(runVerifications.runId, [...ids]), failedCheck))
            .orderBy(asc(runVerifications.createdAt))
        ),
        waiting: store.waitingOf(
          idsOf(
            shown.filter(run => run.loopDigest !== undefined && run.waiting === undefined),
            [...working, 'canceled']
          )
        ),
        own: rowsFor(workingIds, ids =>
          db
            .select({
              runId: runs.id,
              claimed: programClaimed,
              kind: ownDisplayKind,
              recordedKind: runs.displaySinceKind,
              recordedSince: runs.displaySince,
              waitedOnChildrenAt: runs.waitedOnChildrenAt
            })
            .from(runs)
            .where(inArray(runs.id, [...ids]))
        ),
        online: onlineRunnersIn(db, servedWork, now),
        presences: runnerPresencesIn(db, servedWork),
        times: timesBelow(db, workingIds),
        slotWaitOf: slotWaitsOf(db, store, workingIds, now),
        refusingResume: rowsFor(idsOf(shown, ['failed']), ids =>
          db
            .select({ id: runs.id })
            .from(runs)
            .where(and(inArray(runs.id, [...ids]), isNotNull(runs.notResumableReason)))
        )
      },
      { concurrency: 'unbounded' }
    )

    const ownOf = new Map(own.map(run => [run.runId, run]))
    const refused = new Set(refusingResume.map(run => run.id))

    return (run: Run) => {
      const served = online.get(run.workspaceId)
      const ofRun = attempts.filter(attempt => attempt.runId === run.id)

      const recorded = ownOf.get(run.id)
      const present = presences.get(run.workspaceId)
      const requestedByUserId = run.trigger.metadata?.requestedByUserId

      const wait = { waiting: [...(run.waiting ?? waiting.get(run.id) ?? [])], ...slotWaitOf(run.id) }

      const input = {
        ...wait,
        run,
        steps: stepsOf(ofRun),
        unstartedJudges: unstartedJudgesOf(ofRun),
        classifierSteps: classifierStepsOf(ofRun),
        questions: asked.filter(question => question.runId === run.id),
        children: children.flatMap(child =>
          child.parentRunId === run.id
            ? [
                {
                  runId: child.id,
                  name: childName(child.deferredName),
                  status: child.status,
                  createdAt: child.createdAt.toISOString(),
                  unsettled: unsettled.get(child.id)
                }
              ]
            : []
        ),
        claimed: recorded?.claimed === true,
        failedChecks: failedChecks.flatMap(check => (check.runId === run.id ? [check.step] : [])),
        questionsBelow: below.get(run.id) ?? [],
        runnerOnline: served !== undefined && servesRun(served, { teamId: run.teamId, requestedByUserId })
      }

      const display = runDisplay(input)

      const since = runDisplaySince({
        run,
        state: display.state,
        own: {
          kind: recorded?.kind ?? display.state,
          // A kind recorded for another state is of a write that recorded none, so when it changed is unknown.
          since: recorded?.kind === recorded?.recordedKind ? (recorded?.recordedSince?.toISOString() ?? null) : null
        },
        waitedOnChildrenAt: recorded?.waitedOnChildrenAt?.toISOString(),
        questionsBelow: times(run.id),
        ...(present === undefined
          ? { eligibleRunners: [] }
          : eligiblePresences(present, { teamId: run.teamId, requestedByUserId })),
        now: now.toISOString()
      })

      return {
        display,
        projectedStatus: projectRunStatus({ ...input, resumable: isResumable(run, refused) }, display, since),
        waitsOnlyForSlot: waitsOnlyForSlot(wait),
        openQuestions: input.questions.length + input.questionsBelow.length
      }
    }
  })

export const runDisplays = (
  db: KitmanDb['Service'],
  store: RunWaits,
  shown: readonly Run[],
  now: Date
): Effect.Effect<(run: Run) => ShownRun, Error> =>
  Effect.map(runDisplaysWithSlots(db, store, shown, now), shownOf => run => {
    const { display, projectedStatus } = shownOf(run)

    return { display, projectedStatus }
  })

/** The projected status of each of these Runs the reader may read, by its id. */
export const runProjectedStatuses = (
  db: KitmanDb['Service'],
  store: RunWaits,
  runIds: readonly string[],
  now: Date
): Effect.Effect<ReadonlyMap<string, RunProjectedStatus>, Error> =>
  Effect.gen(function* () {
    if (runIds.length === 0) return new Map()

    const rows = yield* db
      .select()
      .from(runs)
      .where(and(inArray(runs.id, [...new Set(runIds)]), readableRun(yield* TeamReader)))

    const shown = rows.map(runFromRow)
    const shownOf = yield* runDisplays(db, store, shown, now)

    return new Map(shown.map(run => [run.id, shownOf(run).projectedStatus]))
  })
