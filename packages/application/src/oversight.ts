import { LoopIntent } from '@kitman/core/kit-declarations'
import { judgementPrefix } from './runs-below'
import { guard } from '@kitman/core/schema'
import {
  kits,
  kitVersions,
  runArtifacts,
  runs,
  stepAttempts,
  tasks,
  teams,
  workUnits,
  type TaggedJson
} from '@kitman/db'
import {
  choiceLaunch,
  createId,
  firstChoice,
  kitmanActorIds,
  mergeAgentInstructions,
  RunSteerInput,
  safeFailureSummary,
  type BoundaryChange,
  JudgementNeeds,
  type ResolvedAgent,
  type RouteModelChoicesResult
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { emitAttemptEndedSignalsIn, emitCanceledStepSettledIfDoneIn } from './signal-producers'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  boundChange,
  boundOutput,
  CorrectionsLive,
  Drift,
  DriftLive,
  driftStoreOn,
  Intents,
  IntentsLive,
  intentStoreOn,
  JudgeLauncher,
  type JudgeRoute,
  Judgements,
  JudgementsLive,
  judgementStoreOn,
  OwnerNotifications,
  type JudgeResult,
  JudgeUnlaunchable,
  RunFacts,
  RunNotFound,
  RunSteering,
  renderIntentBrief,
  type IntentAuthor,
  type IntentSeedRequest,
  type Queryable
} from '@kitman/oversight'
import { and, asc, countDistinct, desc, eq, inArray, isNull, like } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { KitmanDb } from './db'
import { ApplicationError } from './errors'
import { platformJudge } from './judge-agent'
import { buildChoiceRecord, createAgentStepAttempt } from './program-run/choice-record'
import { resolveRunStepRouting, routedThatCanRun } from './program-run/model-routing'
import { resolveProgramAgentWithProvenance, runManifest } from './loop-catalog'
import { deliveryOwnerOf, notify } from './notifications'
import { insertAgentStepUnit, settleWorkUnit, type Transaction } from './program-journal'
import { agentWorkClaimable } from './runner-eligibility'
import { sendSteer, wakeSteeredWaits } from './steering'
import { Notifications } from '@kitman/tasks/application'

const settledStatuses: readonly string[] = ['completed', 'failed', 'canceled', 'expired']

/** The out-of-scope list of the plan a Task's ticket came from, as its latest stored spec holds it. */
export const planOutOfScopeOf = (db: Queryable, task: { readonly origin: TaggedJson }) =>
  Effect.gen(function* () {
    const planRunId =
      task.origin.kind === 'plan_ticket' && RuntimeType.isString(task.origin.runId) ? task.origin.runId : undefined

    if (planRunId === undefined) return []

    const [spec] = yield* db
      .select({ data: runArtifacts.dataJson })
      .from(runArtifacts)
      .where(and(eq(runArtifacts.runId, planRunId), eq(runArtifacts.kind, 'plan_spec')))
      .orderBy(desc(runArtifacts.createdAt))
      .limit(1)

    const outOfScope = RuntimeType.isJsonObject(spec?.data) ? spec.data.outOfScope : undefined

    return Array.isArray(outOfScope) ? outOfScope.filter(RuntimeType.isString) : []
  })

const declaresIntent = guard(LoopIntent)

const isPrivate = (db: Queryable, teamId: string | null) =>
  Effect.gen(function* () {
    if (teamId === null) return false

    const [team] = yield* db.select({ visibility: teams.visibility }).from(teams).where(eq(teams.id, teamId)).limit(1)

    return team?.visibility === 'private'
  })

/** Whether the Run pins a Kit of a private Team other than its own. */
const kitPrivateToAnotherTeam = (db: Queryable, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    if (run.kitVersionId === null) return false

    const [owner] = yield* db
      .select({ teamId: kits.teamId })
      .from(kitVersions)
      .innerJoin(kits, eq(kits.id, kitVersions.kitId))
      .where(eq(kitVersions.id, run.kitVersionId))
      .limit(1)

    const ownerTeamId = owner?.teamId ?? null

    return ownerTeamId !== null && ownerTeamId !== run.teamId && (yield* isPrivate(db, ownerTeamId))
  })

/** What the Run's manifest declares, as far as the Run's own Team may read it. */
const loopIntentOf = (db: Queryable, run: typeof runs.$inferSelect, manifest: JsonValue | undefined) =>
  Effect.gen(function* () {
    const intent = RuntimeType.isJsonObject(manifest) ? manifest.intent : undefined

    if (!declaresIntent(intent)) return undefined

    return intent !== 'task' && (yield* kitPrivateToAnotherTeam(db, run))
      ? { goal: `Run the ${run.loopId} Loop`, doneWhen: [] }
      : intent
  })

/** The record a review's scope seat left of judging the criteria Kitman gave it, beside the head the Run delivered. */
const ReviewedScopeRecord = Schema.Struct({
  revision: Schema.String,
  scope: Schema.Struct({
    met: Schema.Boolean,
    judged: Schema.Struct({ head: Schema.String, criteria: Schema.Array(Schema.String) })
  })
})

/**
 * The criteria a Loop declaring `reviewsScope` recorded its own review judging, on the head its Output delivered;
 * undefined without that record.
 */
export const reviewedCriteriaOf = (
  manifest: JsonValue | undefined,
  output: JsonValue | undefined
): readonly string[] | undefined => {
  if (!RuntimeType.isJsonObject(manifest) || manifest.reviewsScope !== true) return undefined
  const record = Schema.decodeUnknownOption(ReviewedScopeRecord)(output)

  return Option.isSome(record) && record.value.scope.judged.head === record.value.revision
    ? record.value.scope.judged.criteria
    : undefined
}

/** Oversight's view of a Run: the Run row, its Loop and its Task as the ContextPack reads it. */
export const runFactsOn = (db: Queryable) =>
  Layer.succeed(RunFacts)({
    run: runId =>
      Effect.gen(function* () {
        const [run] = yield* db.select().from(runs).where(eq(runs.id, runId)).limit(1)

        if (run === undefined) return yield* new RunNotFound({ message: 'Run not found' })

        const [task] =
          run.taskId === null
            ? []
            : yield* db
                .select({
                  title: tasks.title,
                  description: tasks.description,
                  acceptanceCriteria: tasks.acceptanceCriteriaJson,
                  promise: tasks.promise,
                  outOfScope: tasks.outOfScopeJson,
                  origin: tasks.originJson
                })
                .from(tasks)
                .where(eq(tasks.id, run.taskId))
                .limit(1)

        const deliveryOwnerUserId = deliveryOwnerOf(run)

        const manifest = yield* runManifest(db, run)
        const intent = yield* loopIntentOf(db, run, manifest)
        const output = run.status === 'completed' && run.outputJson !== null ? run.outputJson : undefined
        const reviewedCriteria = reviewedCriteriaOf(manifest, output)

        return {
          id: run.id,
          workspaceId: run.workspaceId,
          ...(run.teamId === null ? undefined : { teamId: run.teamId }),
          privateTeam: yield* isPrivate(db, run.teamId),
          ...(run.repoBindingId === null ? undefined : { repoBindingId: run.repoBindingId }),
          loop: run.loopId,
          ...(run.taskId === null ? undefined : { taskId: run.taskId }),
          ...(run.parentRunId === null ? undefined : { parentRunId: run.parentRunId }),
          ...(intent === undefined ? undefined : { intent }),
          ...(deliveryOwnerUserId === undefined ? undefined : { deliveryOwnerUserId }),
          settled: settledStatuses.includes(run.status),
          completed: run.status === 'completed',
          ...(run.inputJson === null ? undefined : { input: run.inputJson }),
          ...(output === undefined ? undefined : { output }),
          ...(reviewedCriteria === undefined ? undefined : { reviewedCriteria }),
          closed: run.latestClosureJson !== null,
          // A program Run admits its agent work background-routed; nothing routes it foreground yet.
          routing: 'background',
          planOutOfScope: task === undefined ? [] : yield* planOutOfScopeOf(db, task),
          ...(task === undefined
            ? undefined
            : {
                task: {
                  title: task.title,
                  ...(task.description === null ? undefined : { description: task.description }),
                  acceptanceCriteria: task.acceptanceCriteria,
                  ...(task.promise === null ? undefined : { promise: task.promise }),
                  outOfScope: task.outOfScope
                }
              })
        }
      }),
    goingOnTask: taskId =>
      Effect.map(
        db
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.taskId, taskId),
              isNull(runs.parentRunId),
              inArray(runs.status, ['pending', 'running', 'blocked'])
            )
          )
          .orderBy(asc(runs.id)),
        rows => rows.map(row => row.id)
      )
  })

/** Oversight's Intents, reading and writing through `db`, which may be the transaction recording the cause. */
export const intentsOn = (db: Queryable) =>
  IntentsLive.pipe(Layer.provide(Layer.mergeAll(intentStoreOn(db), runFactsOn(db))))

export const IntentsAppLive = Layer.unwrap(Effect.map(KitmanDb, intentsOn))

/** Seeds a Run's Intent in its admission transaction. */
export const seedIntentIn = (db: Queryable, input: IntentSeedRequest) =>
  Effect.flatMap(Intents, intents => intents.seed(input)).pipe(Effect.provide(intentsOn(db)))

/** Holds a going Run to the constraints of the `kitman.config.ts` a Runner read; returns those it added. */
export const holdConfigConstraintsIn = (
  db: Queryable,
  input: {
    readonly runId: string
    readonly file: string
    readonly constraints: readonly string[]
    readonly author: IntentAuthor
  }
) => Effect.flatMap(Intents, intents => intents.holdConfigConstraints(input)).pipe(Effect.provide(intentsOn(db)))

/** The Run's current Intent as an agent Step's brief states it; undefined for a Run older than Intents. */
export const intentBriefIn = (db: Queryable, runId: string) =>
  Effect.flatMap(Intents, intents => intents.current(runId)).pipe(
    Effect.map(record => (record === undefined ? undefined : renderIntentBrief(record.intent))),
    Effect.provide(intentsOn(db))
  )

export { judgementPrefix }

export const isJudgement = (attempt: { readonly deferredName: string | null }) =>
  attempt.deferredName?.startsWith(judgementPrefix) === true

/**
 * A base sync only merges the target branch in: it is no boundary of its own and is handed no steers or Corrections,
 * which wait for the next Step that works on the change, whose boundary judges everything since.
 */
export const isBaseSync = (attempt: { readonly deferredName: string | null }) =>
  attempt.deferredName?.startsWith('sync/') === true

/** An `applyChange` Step brings in a change merged elsewhere, as a base sync does, and is likewise no boundary. */
export const isChangeApply = (attempt: { readonly deferredName: string | null }) =>
  attempt.deferredName?.startsWith('apply/') === true

/** The Run and the `judge` Agent that judges it: an installed Kit's, else the platform's. */
const judgeOf = (tx: Transaction, runId: string) =>
  Effect.gen(function* () {
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).limit(1)

    if (run === undefined) return yield* new RunNotFound({ message: 'Run not found' })

    const resolvedOwn = yield* resolveProgramAgentWithProvenance(tx, {
      workspaceId: run.workspaceId,
      teamId: run.teamId ?? undefined,
      agent: 'judge'
    })

    const own = resolvedOwn?.agent

    // A Kit's `judge` layers over the platform's, as an Agent over the one it extends.
    const instructions =
      own?.instructions === undefined
        ? platformJudge.instructions
        : mergeAgentInstructions(platformJudge.instructions ?? '', own.instructions)

    const agent: ResolvedAgent =
      own === undefined
        ? platformJudge
        : {
            ...platformJudge,
            ...own,
            ...(instructions === undefined ? undefined : { instructions })
          }

    const routed = yield* resolveRunStepRouting(tx, {
      run,
      agent,
      agentId: 'judge',
      role: 'judge',
      needs: JudgementNeeds
    })

    return { run, agent, resolvedOwn, routed }
  })

const judgementRouting = (routed: RouteModelChoicesResult) =>
  routedThatCanRun('judge', routed, JudgementNeeds).pipe(
    Effect.mapError(noHarness => new JudgeUnlaunchable({ message: noHarness.message }))
  )

/** Launches Judgements as background StepAttempts of the Workspace's `judge` Agent, with no checkout. */
export const judgeLauncherOn = (tx: Transaction) =>
  Layer.succeed(JudgeLauncher)({
    route: runId =>
      Effect.gen(function* () {
        const { run, agent, resolvedOwn, routed } = yield* judgeOf(tx, runId)
        const { choices, provenance } = yield* judgementRouting(routed)

        return {
          eligibleRunnerOnline: Effect.flatMap(currentDate, now =>
            agentWorkClaimable(tx, { runId, choices, needs: JudgementNeeds, now })
          ),
          launch: (input: Parameters<JudgeRoute['launch']>[0]) =>
            Effect.gen(function* () {
              const now = yield* currentDate

              const [judged] = yield* tx
                .select({ count: countDistinct(stepAttempts.stepKey) })
                .from(stepAttempts)
                .where(and(eq(stepAttempts.runId, run.id), like(stepAttempts.deferredName, `${judgementPrefix}%`)))

              const stepAttemptId = createId()

              yield* createAgentStepAttempt(
                tx,
                {
                  id: stepAttemptId,
                  workspaceId: run.workspaceId,
                  teamId: run.teamId,
                  ...(run.taskId === null ? undefined : { taskId: run.taskId }),
                  runId: run.id,
                  stepKey: `judge:${(judged?.count ?? 0) + 1}`,
                  sequence: 0,
                  required: false,
                  outputRejections: 0,
                  reviewEvidenceJson: [],
                  attempt: 1,
                  status: 'waiting',
                  inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
                  executionJson: { agent: { id: 'judge' }, metadata: { role: 'judge' } },
                  deferredName: `${judgementPrefix}${input.judgementId}`,
                  checkout: 'none',
                  launchJson: {
                    role: 'judge',
                    agentId: 'judge',
                    ...choiceLaunch(firstChoice(choices)),
                    choices,
                    domain: provenance.domain,
                    routing: provenance,
                    prompt:
                      agent.instructions === undefined
                        ? input.instruction
                        : `${agent.instructions}\n\n${input.instruction}`,
                    outputSchema: input.outputSchema,
                    untrustedEvidence: input.untrustedEvidence
                  },
                  createdAt: now,
                  updatedAt: now
                },
                buildChoiceRecord({
                  agentId: 'judge',
                  resolved: resolvedOwn,
                  choices,
                  routing: provenance
                })
              )
              yield* insertAgentStepUnit(tx, {
                id: stepAttemptId,
                workspaceId: run.workspaceId,
                teamId: run.teamId,
                runId: run.id,
                launchJson: null,
                createdAt: now
              })

              return { stepAttemptId }
            })
        }
      }),
    withdraw: (stepAttemptId, reason) =>
      Effect.gen(function* () {
        const [judging] = yield* tx
          .select({ status: stepAttempts.status, leaseId: workUnits.leaseId })
          .from(stepAttempts)
          .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
          .where(eq(stepAttempts.id, stepAttemptId))
          .for('update')
          .limit(1)

        if (judging === undefined || !['pending', 'waiting'].includes(judging.status)) return true

        if (judging.leaseId !== null) return false
        const now = yield* currentDate

        const [canceled] = yield* tx
          .update(stepAttempts)
          .set({ status: 'canceled', failureSummary: safeFailureSummary(reason), completedAt: now, updatedAt: now })
          .where(eq(stepAttempts.id, stepAttemptId))
          .returning()

        yield* settleWorkUnit(tx, stepAttemptId, 'canceled', now)

        if (canceled !== undefined) {
          yield* emitAttemptEndedSignalsIn(tx, canceled, now)
          yield* emitCanceledStepSettledIfDoneIn(
            tx,
            {
              workspaceId: canceled.workspaceId,
              teamId: canceled.teamId,
              runId: canceled.runId,
              stepKey: canceled.stepKey
            },
            now
          )
        }

        return true
      })
  })

const ownerNotificationsOn = (db: Queryable) =>
  Layer.effect(OwnerNotifications)(
    Effect.map(Notifications, notifications => ({
      driftUnresolved: input =>
        db
          .transaction(tx =>
            Effect.gen(function* () {
              const [run] = yield* tx.select().from(runs).where(eq(runs.id, input.runId)).limit(1)

              if (run !== undefined)
                yield* notify(tx, {
                  run,
                  kind: 'drift_unresolved',
                  cause: input.cause,
                  ...(input.shown === undefined ? undefined : { shown: input.shown })
                })
            })
          )
          .pipe(Effect.provideService(Notifications, notifications))
    }))
  )

const oversightActor = { actorType: 'agent', actorId: kitmanActorIds.oversight } as const

const steerable = guard(RunSteerInput)

/**
 * Corrections through the Run's steering. A Run that cannot be steered now, or a Correction a steer could not carry, is
 * refused, not failed.
 */
const runSteeringOn = (db: Queryable) =>
  Layer.succeed(RunSteering)({
    steer: ({ runId, ...steer }) =>
      steerable(steer)
        ? Effect.flatMap(currentDate, now =>
            db.transaction(tx => sendSteer(tx, { runId, ...steer, sender: oversightActor, now }))
          ).pipe(
            Effect.tap(() => wakeSteeredWaits(db, runId)),
            Effect.as(true),
            Effect.catchIf(
              error => error instanceof ApplicationError,
              () => Effect.succeed(false)
            )
          )
        : Effect.succeed(false)
  })

const correctionsOn = (db: Queryable) =>
  CorrectionsLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(driftStoreOn(db), intentStoreOn(db), runFactsOn(db), runSteeringOn(db), ownerNotificationsOn(db))
    )
  )

const judgementsOn = (tx: Transaction) =>
  JudgementsLive.pipe(Layer.provide(Layer.mergeAll(judgementStoreOn(tx), judgeLauncherOn(tx), correctionsOn(tx))))

/** Oversight's Drift checks, reading and writing through `db`, which may be the transaction recording the cause. */
export const driftOn = (db: Queryable) =>
  DriftLive.pipe(Layer.provide(Layer.mergeAll(correctionsOn(db), judgementStoreOn(db))))

export const DriftAppLive = Layer.unwrap(Effect.map(KitmanDb, driftOn))

const evidenceOf = (
  checkout: string | null,
  result: { readonly output: JsonValue; readonly boundary?: BoundaryChange }
) => {
  if (checkout !== 'write') return { evidence: boundOutput(JSON.stringify(result.output, null, 2)) }

  if (result.boundary === undefined)
    return { uncheckedReason: 'The Runner reported no change for this boundary, so its rules went unchecked' }

  return {
    evidence: boundChange({
      changedPaths: result.boundary.changedPaths,
      omittedPaths: result.boundary.omittedPaths,
      files: result.boundary.files.map(file => ({ path: file.path, diff: file.excerpt, truncated: file.truncated }))
    })
  }
}

/** Hands Oversight an agent Step's accepted Output or a command's pushed change, in the transaction recording it. */
export const boundaryReachedIn = (
  tx: Transaction,
  attempt: { readonly id: string; readonly runId: string; readonly stepKey: string; readonly checkout: string | null },
  result: { readonly output: JsonValue; readonly boundary?: BoundaryChange }
) =>
  Effect.gen(function* () {
    const judgeable = yield* Effect.flatMap(Drift, drift =>
      drift.boundaryReached({
        runId: attempt.runId,
        stepAttemptId: attempt.id,
        stepKey: attempt.stepKey,
        ...evidenceOf(attempt.checkout, result)
      })
    ).pipe(Effect.provide(driftOn(tx)))

    if (judgeable)
      yield* Effect.flatMap(Judgements, judgements => judgements.boundaryReached(attempt.runId)).pipe(
        Effect.provide(judgementsOn(tx))
      )
  })

/** Hands Oversight a judge StepAttempt's end, in the transaction that settles it. */
export const judgementSettledIn = (
  tx: Transaction,
  attempt: { readonly runId: string; readonly deferredName: string },
  result: JudgeResult
) =>
  Effect.flatMap(Judgements, judgements =>
    judgements.settled({
      runId: attempt.runId,
      judgementId: attempt.deferredName.slice(judgementPrefix.length),
      result
    })
  ).pipe(Effect.provide(judgementsOn(tx)))

/** A Run reached `completed`: Oversight checks its rules and judges it, in the transaction that records it. */
export const runFinishedIn = (tx: Transaction, runId: string) =>
  Effect.flatMap(Judgements, judgements => judgements.runFinished(runId)).pipe(Effect.provide(judgementsOn(tx)))

/** A Run failed or was stopped: what waits to be judged is skipped. */
export const runSettledIn = (tx: Transaction, runId: string) =>
  Effect.flatMap(Judgements, judgements => judgements.runSettled(runId)).pipe(Effect.provide(judgementsOn(tx)))
