import {
  reportedUnsettled,
  runDisplay,
  tokensSpent,
  tokenTotal,
  type AttemptTokens,
  type QuestionBelow,
  type Run,
  type RunDisplay,
  type AgentEffort,
  type SkippedChoice,
  type StepFallback,
  safeFailureSummary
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
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, asc, count, eq, gt, inArray, isNotNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDb } from './db'
import type { Transaction } from './program-journal'
import type { ProgramRunStore } from './program-run.store'
import { questionFromRow } from './run.service'
import { firstPassedOver, placedStepChoices } from './program-run/quota-wait'
import { currentChild, inRunsBelow, reportsUnsettled } from './runs-below'
import { attachedToWorkspace } from './runner-eligibility'
import { liveReplica, onlineRunnersIn, onlineRunnersOf, servesRun } from './runner-fit'

/** Whether a personal Runner of `ownerUserId` that runs deploy scripts, or commands, is online for the Workspace. */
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
          sql`(${runners.capabilitiesJson}->>${input.capability ?? 'deploy'})::boolean IS TRUE`,
          liveReplica(input.now)
        )
      )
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
  // Before Kitman recorded `harnessRan`, reported counts or an accepted Output showed it; a base sync the Runner found
  // up to date stores an Output no agent wrote.
  ranAgent: sql<boolean>`coalesce(${stepAttempts.launchJson} ? 'harnessRan', false) or ${stepAttempts.tokensReported} is true or (${stepAttempts.submittedOutputJson} is not null and not (${stepAttempts.deferredName} like 'sync/%' and ${stepAttempts.submittedOutputJson}->>'status' = 'up_to_date'))`,
  ranHarness: sql<string | null>`${stepAttempts.launchJson}->>'harness'`,
  ranModel,
  ranEffort: sql<AgentEffort | null>`${stepAttempts.launchJson}->>'effort'`,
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
          eq(stepAttempts.tokensReported, true)
        )
      )
      .where(inRunsBelow([runId], readableTeam(runs.teamId, reader)))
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
      sql`with recursive below(id, child, depth) as (select child_runs.id, child_runs.id, 0 from ${runs} as child_runs where ${inArray(sql.raw('child_runs.parent_run_id'), [...runIds])} and ${currentChild('child_runs', reader)} union all select deeper_runs.id, below.child, below.depth + 1 from ${runs} as deeper_runs join below on deeper_runs.parent_run_id = below.id where ${currentChild('deeper_runs', reader)}) select below.child, ${runs.outputJson} as output from below join ${runs} on ${runs.id} = below.id where ${runs.outputJson} @? ${reportsUnsettled} order by below.depth, ${runs.createdAt}, ${runs.id}`
    )

    for (const { child, output } of reporting.rows) {
      const items = reported.get(child)
      const unsettled = reportedUnsettled(output) ?? []

      if (items === undefined) reported.set(child, [...unsettled])
      else for (const item of unsettled) items.push(item)
    }

    return reported
  })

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
      .where(inRunsBelow(runIds, and(inArray(runs.status, working), readableTeam(runs.teamId, reader))))
      .orderBy(asc(questions.createdAt), asc(questions.id))

    const runOf = new Map(reached.map(run => [run.id, run]))
    const asked = new Map<string, QuestionBelow[]>(runIds.map(id => [id, []]))

    for (const { id, question } of reached) {
      if (question === null) continue

      const names: string[] = []

      for (let run = runOf.get(id); run !== undefined; run = runOf.get(run.parentRunId ?? '')) {
        names.unshift(run.deferredName === null ? run.loopId : run.deferredName.replace(/^call\//, ''))
        asked.get(run.parentRunId ?? '')?.push({ name: names.join(' › '), question: questionFromRow(question) })
      }
    }

    return asked
  })

/** These Runs' open Questions, oldest first. One statement checks the reader may read their Runs and reads them. */
export const readableQuestions = (db: KitmanDb['Service'], runIds: readonly string[]) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const open = yield* db
      .select({ question: questions })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .where(
        and(inArray(questions.runId, [...runIds]), eq(questions.status, 'open'), readableTeam(runs.teamId, reader))
      )
      .orderBy(asc(questions.createdAt))

    return open.map(({ question }) => questionFromRow(question))
  })

/** Reads what the displays (ADR-0072) of these Runs need, for them all at once, and gives each Run's. */
export const runDisplays = (
  db: KitmanDb['Service'],
  store: ProgramRunStore['Service'],
  shown: readonly Run[],
  now: Date
): Effect.Effect<(run: Run) => RunDisplay, Error> =>
  Effect.gen(function* () {
    const runIds = shown.map(run => run.id)
    const reader = yield* TeamReader

    const { attempts, asked, below, children, unsettled, failedChecks, waiting, claimed, online } = yield* Effect.all(
      {
        attempts: db
          .select({ runId: stepAttempts.runId, ...shownAttemptColumns })
          .from(stepAttempts)
          .where(and(inArray(stepAttempts.runId, runIds), isNotNull(stepAttempts.deferredName)))
          .orderBy(asc(stepAttempts.createdAt), asc(stepAttempts.attempt)),
        asked: readableQuestions(db, runIds),
        below: questionsBelow(db, runIds),
        children: db
          .select({
            id: runs.id,
            parentRunId: runs.parentRunId,
            deferredName: runs.parentDeferredName,
            status: runs.status,
            createdAt: runs.createdAt
          })
          .from(runs)
          .where(and(inArray(runs.parentRunId, runIds), readableTeam(runs.teamId, reader)))
          .orderBy(asc(runs.createdAt)),
        unsettled: unsettledBelow(db, runIds),
        failedChecks: db
          .select({ runId: runVerifications.runId, step: runVerifications.step })
          .from(runVerifications)
          .where(and(inArray(runVerifications.runId, runIds), eq(runVerifications.status, 'failed')))
          .orderBy(asc(runVerifications.createdAt)),
        waiting: store.waitingOf(
          shown.flatMap(run => (run.loopDigest !== undefined && run.waiting === undefined ? [run.id] : []))
        ),
        claimed: db
          .selectDistinct({ runId: workUnits.runId })
          .from(workUnits)
          .where(
            and(inArray(workUnits.runId, runIds), eq(workUnits.kind, 'orchestration'), gt(workUnits.leaseAttempt, 0))
          ),
        online: onlineRunnersIn(
          db,
          shown.map(run => ({ workspaceId: run.workspaceId, teamId: run.teamId ?? null })),
          now
        )
      },
      { concurrency: 'unbounded' }
    )

    const leased = new Set(claimed.map(unit => unit.runId))

    return (run: Run) => {
      const served = online.get(run.workspaceId)

      return runDisplay({
        run,
        steps: stepsOf(attempts.filter(attempt => attempt.runId === run.id)),
        questions: asked.filter(question => question.runId === run.id),
        children: children.flatMap(child =>
          child.parentRunId === run.id
            ? [
                {
                  runId: child.id,
                  name: (child.deferredName ?? '').replace(/^call\//, ''),
                  status: child.status,
                  createdAt: child.createdAt.toISOString(),
                  unsettled: unsettled.get(child.id)
                }
              ]
            : []
        ),
        waiting: [...(run.waiting ?? waiting.get(run.id) ?? [])],
        claimed: leased.has(run.id),
        failedChecks: failedChecks.flatMap(check => (check.runId === run.id ? [check.step] : [])),
        questionsBelow: below.get(run.id) ?? [],
        runnerOnline:
          served !== undefined &&
          servesRun(served, { teamId: run.teamId, requestedByUserId: run.trigger.metadata?.requestedByUserId })
      })
    }
  })
