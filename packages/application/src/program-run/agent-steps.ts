import {
  agentChoices,
  choiceLaunch,
  createId,
  firstChoice,
  launchChoices,
  offeredChoice,
  reportedModelName,
  safeFailureSummary,
  type AgentChoice,
  type BoundaryChange,
  type CatchUp,
  type AttemptTokens,
  type HarnessHold,
  type HarnessHoldReason,
  type SkippedChoice,
  type StepRestart
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import {
  questions,
  repoBindings,
  runnerHarnessHolds,
  runners,
  runs,
  stepAttempts,
  transcriptEntries,
  workSessionUpdates,
  workUnits,
  type ProgramStepLaunch
} from '@kitman/db'
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  notExists,
  or,
  sql
} from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { heldLeaseWhere, holdsLease } from '../lease'
import { declaredSecrets, resolveProgramAgent, runManifest } from '../loop-catalog'
import { insertAgentStepUnit, settleAgentStep, settleWorkUnit, type Transaction } from '../program-journal'
import {
  forgetCheckpoints,
  forgetFailedSessions,
  recordCheckpoint,
  resumePoint,
  settledCheckpoints,
  type CheckpointSession,
  type StepCheckpoint
} from '../step-checkpoints'
import { intentBriefIn, isBaseSync, isJudgement, judgementPrefix } from '../oversight'
import { claimableRun, unpausedRun } from '../runner-eligibility'
import { failPendingSteers, pendingSteers, recordSteerDelivery, takeQueuedSteers } from '../steering'
import {
  type ProgramLease,
  type StoreContext,
  staleLease,
  heartbeatLease,
  leaseWorkUnit,
  replicaHasRoom,
  claimOf,
  lockWorkUnit,
  releaseLease,
  requireLease,
  requireGranted,
  anyRow,
  claimOrderBy,
  reachedWorkUnit,
  heldByClaim,
  lapsedLease,
  type TeamReach
} from './shared'
import { manifestOf } from './admission'
import {
  firstPassedOver,
  hasUntriedChoice,
  launchableAt,
  liveHolds,
  nextReset,
  passedOver,
  placedStepChoices,
  refusedOffDefault
} from './quota-wait'

type StepAttempt = typeof stepAttempts.$inferSelect

export type ResumedCheckpoint = Omit<StepCheckpoint, 'session'> & {
  readonly session?: CheckpointSession & { readonly url: string; readonly headers?: Record<string, string> }
}

const sessionUrlSeconds = 15 * 60

type LeasedAgentStep = { readonly attempt: StepAttempt; readonly unit: typeof workUnits.$inferSelect }

/** A claimed agent Step, with what its brief is built from. */
export type ClaimedAgentStep = LeasedAgentStep & {
  readonly launch: ProgramStepLaunch & { readonly harness: string }
  readonly run: typeof runs.$inferSelect
  readonly repoBinding?: typeof repoBindings.$inferSelect
  /** SessionUpdates the Step's earlier attempts recorded, oldest first. */
  readonly handoff: readonly { readonly attempt: number; readonly kind: string; readonly content: string }[]
  /** Steers sent while no agent Session was live; the claim delivers them. */
  readonly steering: readonly string[]
  /** What the agent asked last and what came of it, for an attempt that stopped while it waited or after. */
  readonly lastQuestion?: { readonly prompt: string; readonly answer?: string }
  /** The last Transcript entry this attempt holds, when it ran before. */
  readonly transcriptSequence?: number
  readonly intent?: string
  /** Where the Run's first write Step started. */
  readonly runBaseRevision?: string
}

export interface AgentStepsStore {
  /** Launches a program's agent Step as a StepAttempt; a replay gets back the one it already launched. */
  readonly startAgentStep: (
    lease: ProgramLease,
    launch: {
      readonly step: string
      readonly deferredName: string
      readonly role: string
      readonly agentId: string
      readonly prompt: string
      /** The skill the Step runs, whose body the brief puts ahead of the prompt. */
      readonly skill?: string
      readonly outputSchema: JsonValue
      /** Secrets for the Step's sandbox; each must be one the Loop declares. */
      readonly secrets?: readonly string[]
      /** The Step's time budget across its attempts; the Step fails once it runs past it. */
      readonly timeoutMillis?: number
      /** The branch whose head the Runner merges into the checkout before the agent starts. */
      readonly mergeTarget?: string
    }
  ) => Effect.Effect<{ readonly stepAttemptId: string }, Error>
  /** Claims the oldest agent Step this Runner can run. An attempt whose Runner died is retried as a new attempt. */
  readonly claimAgentStep: (input: {
    readonly workspaceId: string
    readonly teamIds: readonly string[]
    /** The Runner reaches every Team of the Workspace, so `teamIds` need not list them. */
    readonly everyTeam?: boolean
    /** The personal Runner also serves its owner's work in Workspaces they attached it to. */
    readonly attached?: boolean
    readonly wholeWorkspace?: boolean
    readonly runnerId: string
    readonly runnerReplicaId: string
    readonly capacitySlot: string
    readonly idempotencyKey: string
    /** Harnesses the Runner has; a Step whose Agent needs another is left for a Runner that has it. */
    readonly harnesses: readonly string[]
    /** Where a Step whose Agent names no Harness launches; without it such Steps are left for another Runner. */
    readonly defaultHarness?: string
    /** SandboxBackends the Runner advertises; a Step whose Agent requires another is left for one that has it. */
    readonly sandboxBackends: readonly string[]
    readonly personalOwnerUserId?: string
    readonly leaseDurationSeconds?: number
    /** Claims a completed Run's Judgement instead of a Step that moves a Run forward. */
    readonly finishedJudgement?: boolean
    readonly now?: Date
  }) => Effect.Effect<ClaimedAgentStep | undefined, Error>
  readonly heartbeatAgentStep: (
    lease: ProgramLease,
    leaseDurationSeconds?: number,
    /** The Runner saw the Step's Harness start under this lease. */
    harnessStarted?: boolean
  ) => Effect.Effect<
    {
      readonly settled: boolean
      readonly outputSubmitted: boolean
      readonly outputMerged: boolean
      readonly questionOpen: boolean
    },
    Error
  >
  /** Gives a parked Step back, adding what its Harness spent so far to the attempt. */
  readonly releaseAgentStep: (
    lease: ProgramLease,
    tokens?: AttemptTokens,
    ranModel?: string
  ) => Effect.Effect<void, Error>
  /** Steers waiting to be pushed into a StepAttempt's live Session. */
  readonly pendingSteers: (
    stepAttemptId: string
  ) => Effect.Effect<readonly { readonly messageId: string; readonly text: string }[], Error>
  /** The Runner's report on a pushed steer. */
  readonly recordSteerDelivery: (input: {
    readonly stepAttemptId: string
    readonly messageId: string
    readonly delivered: boolean
  }) => Effect.Effect<void, Error>
  /** Replaces the StepAttempt's checkpoint; its session names a checkpoint file the attempt kept. */
  readonly recordCheckpoint: (lease: ProgramLease, checkpoint: StepCheckpoint) => Effect.Effect<void, Error>
  /**
   * The last checkpoint the Step's earlier attempts left, for a retried StepAttempt to continue from, its session as a
   * presigned GET; without object storage the session is left out.
   */
  readonly resumePoint: (lease: ProgramLease) => Effect.Effect<ResumedCheckpoint | undefined, Error>
  /** Checkpoints of these Teams' settled Runs that are still to be deleted. */
  readonly settledCheckpoints: (teamIds: readonly string[]) => Effect.Effect<
    readonly {
      readonly stepAttemptId: string
      readonly ref: string | null
      readonly repoBinding: typeof repoBindings.$inferSelect | null
    }[],
    Error
  >
  /** Deletes settled Runs' checkpoints whose refs the Runner deleted, and marks their sessions for disposal. */
  readonly forgetCheckpoints: (
    teamIds: readonly string[],
    stepAttemptIds: readonly string[]
  ) => Effect.Effect<void, Error>
  /** The Runner's report: the pushed revision and the Run's change once the Output is in, or why the attempt failed. */
  readonly completeAgentStep: (
    lease: ProgramLease,
    outcome:
      | {
          readonly status: 'completed'
          readonly revision?: string
          readonly boundary?: BoundaryChange
          readonly catchUp?: CatchUp
          /** The target's commit a base sync merged in, or tried to. */
          readonly syncedTarget?: string
          /** How a base sync's merge went when it had nothing to settle. */
          readonly cleanSync?: 'up_to_date' | 'merged'
          readonly tokens?: AttemptTokens
          /** The model the Harness ran, as its session named it. */
          readonly ranModel?: string
        }
      | {
          readonly status: 'failed' | 'canceled'
          readonly failureSummary: string
          /** The launched Harness cannot run on this Runner: it is held, and the Step starts again on its next choice. */
          readonly harnessHold?: HarnessHold
          /** The Harness lost its login while it ran: the Step starts again, signed in afresh, a few times at most. */
          readonly restart?: StepRestart
          readonly tokens?: AttemptTokens
          readonly ranModel?: string
        }
  ) => Effect.Effect<void, Error>
}

type StepClaimant = TeamReach & {
  readonly runnerId: string
  readonly personalOwnerUserId?: string | undefined
  readonly harnesses: readonly string[]
  readonly defaultHarness?: string | undefined
  readonly sandboxBackends: readonly string[]
}

/** The open Question a Step is parked on: it waits for the person, holding no slot. */
export const parkedOnQuestion = (q: Pick<Transaction, 'select'>) =>
  q
    .select({ id: questions.id })
    .from(questions)
    .where(
      and(
        eq(questions.runId, stepAttempts.runId),
        eq(questions.status, 'open'),
        eq(questions.stepKey, stepAttempts.stepKey),
        isNotNull(questions.stepAttemptId)
      )
    )

const refusals = sql`jsonb_array_elements(
  coalesce(${stepAttempts.launchJson}->'failedToStart', '[]'::jsonb) ||
    coalesce(${stepAttempts.launchJson}->'cannotServe', '[]'::jsonb)
)`

const offeredAttempt = (q: Pick<Transaction, 'select'>, input: StepClaimant, now: Date) => {
  const launchable = [...input.harnesses, ...(input.defaultHarness === undefined ? [] : [input.defaultHarness])]

  return and(
    eq(workUnits.kind, 'agent_step'),
    eq(workUnits.status, 'active'),
    eq(stepAttempts.status, 'waiting'),
    isNotNull(stepAttempts.deferredName),
    reachedWorkUnit(q, input, true),
    or(isNull(workUnits.leaseExpiresAt), lte(workUnits.leaseExpiresAt, now)),
    notExists(parkedOnQuestion(q)),
    // A released attempt resumes on what it launched; one whose Runner was lost is retried, and chooses again.
    sql`EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        CASE WHEN ${stepAttempts.startedAt} IS NOT NULL AND ${workUnits.leaseId} IS NULL
          THEN jsonb_build_array(${stepAttempts.launchJson})
          ELSE coalesce(${stepAttempts.launchJson}->'choices', jsonb_build_array(${stepAttempts.launchJson}))
        END
      ) AS choice(value)
      -- As stepChoices reads them.
      LEFT JOIN LATERAL ${refusals} AS refused(value)
        ON choice.value->>'harness' IS NULL
          AND refused.value->>'offDefault' IS NULL
          AND refused.value->>'model' = coalesce(choice.value->>'model', '')
      CROSS JOIN LATERAL (
        SELECT
          coalesce(choice.value->>'harness', refused.value->>'harness', ${input.defaultHarness ?? null}::text) AS harness,
          coalesce(choice.value->>'model', '') AS model
      ) AS launch
      WHERE ${launchable.length === 0 ? sql`false` : inArray(sql`launch.harness`, launchable)}
      AND NOT EXISTS (
        SELECT 1
        FROM ${runnerHarnessHolds}
        WHERE ${runnerHarnessHolds.runnerId} = ${input.runnerId}
          AND ${runnerHarnessHolds.until} > ${now}
          AND ${runnerHarnessHolds.harness} = launch.harness
          AND ${runnerHarnessHolds.model} = launch.model
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ${refusals} AS passed(value)
        WHERE passed.value->>'harness' = launch.harness
          AND passed.value->>'model' = launch.model
          AND (passed.value->>'until' IS NULL OR (passed.value->>'until')::timestamptz > ${now.toISOString()}::timestamptz)
      )
    )`,
    or(
      sql`${stepAttempts.launchJson}->>'sandbox' IS NULL`,
      input.sandboxBackends.length === 0
        ? sql`false`
        : inArray(sql`${stepAttempts.launchJson}->>'sandbox'`, [...input.sandboxBackends])
    )
  )
}

/** An agent Step of a Run still going, which this Runner can run. */
export const offeredStep = (q: Pick<Transaction, 'select'>, input: StepClaimant, now: Date) =>
  and(offeredAttempt(q, input, now), claimableRun(q, workUnits.runId, input), unpausedRun(workUnits.runId))

/** A completed Run's final Judgement: it moves no Run forward, so it comes after all that does. */
export const offeredFinishedJudgement = (q: Pick<Transaction, 'select'>, input: StepClaimant, now: Date) =>
  and(
    offeredAttempt(q, input, now),
    like(stepAttempts.deferredName, `${judgementPrefix}%`),
    claimableRun(q, workUnits.runId, input, ['completed'])
  )

export const agentStepsStore = ({
  db,
  noticed,
  objects,
  redactorFor,
  storedFailureSummary
}: StoreContext): AgentStepsStore => ({
  startAgentStep: (lease, launch) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'agent_work')

        const [launched] = yield* tx
          .select({ id: stepAttempts.id })
          .from(stepAttempts)
          .where(and(eq(stepAttempts.runId, run.id), eq(stepAttempts.deferredName, launch.deferredName)))
          .orderBy(asc(stepAttempts.attempt))
          .limit(1)

        if (launched !== undefined) return { stepAttemptId: launched.id }
        const now = yield* currentDate

        const manifest = yield* runManifest(tx, run)
        const declared = declaredSecrets(manifest)
        const undeclared = (launch.secrets ?? []).filter(name => !declared.includes(name))

        if (undeclared.length > 0)
          return yield* new ApplicationError(
            'capability_denied',
            `Step "${launch.step}" names Secrets its Loop does not declare: ${undeclared.join(', ')}`
          )

        const agent = (yield* resolveProgramAgent(tx, {
          workspaceId: run.workspaceId,
          teamId: run.teamId ?? undefined,
          pinnedVersionId: run.kitVersionId,
          agent: launch.agentId
        }))?.agent

        const choices = agentChoices(agent)
        const stepAttemptId = createId()

        yield* tx.insert(stepAttempts).values({
          id: stepAttemptId,
          workspaceId: run.workspaceId,
          teamId: run.teamId,
          ...(run.taskId === null ? undefined : { taskId: run.taskId }),
          runId: run.id,
          stepKey: launch.step,
          sequence: 0,
          // The migrated table has no defaults for these.
          required: true,
          outputRejections: 0,
          reviewEvidenceJson: [],
          attempt: 1,
          status: 'waiting',
          inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
          executionJson: { agent: { id: launch.agentId }, metadata: { role: launch.role } },
          deferredName: launch.deferredName,
          checkout: run.repoBindingId === null ? 'none' : manifestOf(manifest ?? {}).checkout,
          repoBindingId: run.repoBindingId,
          branch: run.branch,
          baseRevision: run.headRevision ?? (run.baseBranch === null ? null : `origin/${run.baseBranch}`),
          launchJson: {
            role: launch.role,
            agentId: launch.agentId,
            ...choiceLaunch(firstChoice(choices)),
            choices,
            ...(agent?.network === undefined ? undefined : { network: agent.network }),
            ...(agent?.sandbox === undefined ? undefined : { sandbox: agent.sandbox }),
            ...(agent?.tools === undefined ? undefined : { tools: agent.tools }),
            ...(agent?.skills === undefined ? undefined : { skills: agent.skills }),
            ...(launch.secrets === undefined || launch.secrets.length === 0
              ? undefined
              : { secrets: [...launch.secrets] }),
            prompt: agent?.instructions === undefined ? launch.prompt : `${agent.instructions}\n\n${launch.prompt}`,
            ...(launch.skill === undefined ? undefined : { skill: launch.skill }),
            outputSchema: launch.outputSchema,
            ...(launch.timeoutMillis === undefined ? undefined : { timeoutMillis: launch.timeoutMillis }),
            ...(launch.mergeTarget === undefined ? undefined : { mergeTarget: launch.mergeTarget })
          },
          createdAt: now,
          updatedAt: now
        })
        yield* insertAgentStepUnit(tx, {
          id: stepAttemptId,
          workspaceId: run.workspaceId,
          teamId: run.teamId,
          runId: run.id,
          createdAt: now
        })

        return { stepAttemptId }
      })
    ),
  claimAgentStep: input =>
    Effect.gen(function* () {
      const now = input.now ?? (yield* currentDate)

      const heldWhere = and(
        eq(workUnits.kind, 'agent_step'),
        eq(stepAttempts.status, 'waiting'),
        heldByClaim(input, now)
      )

      const offeredWhere = (q: Pick<Transaction, 'select'>) =>
        input.finishedJudgement === true ? offeredFinishedJudgement(q, input, now) : offeredStep(q, input, now)

      const unitIds = () =>
        db.select({ id: workUnits.id }).from(workUnits).innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))

      if (
        !(yield* anyRow(
          unitIds()
            .where(heldWhere)
            .unionAll(unitIds().where(offeredWhere(db)))
            .limit(1)
        ))
      )
        return undefined

      return yield* db.transaction(tx =>
        Effect.gen(function* () {
          const leased = () =>
            tx
              .select({ attempt: stepAttempts, unit: workUnits })
              .from(stepAttempts)
              .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))

          const [held] = yield* leased().where(heldWhere).limit(1)

          const [offered] =
            held === undefined && (yield* replicaHasRoom(tx, input.runnerReplicaId, now))
              ? yield* leased()
                  .where(offeredWhere(tx))
                  .orderBy(...claimOrderBy(now))
                  .for('update', { skipLocked: true })
                  .limit(1)
              : [undefined]

          const candidate = held ?? (offered === undefined ? undefined : yield* retryIfAbandoned(tx, offered, now))

          if (candidate === undefined) return undefined
          const launchJson = candidate.attempt.launchJson

          const choosing = launchJson !== null && candidate.attempt.startedAt === null

          const placed = choosing ? placedStepChoices(launchJson) : []

          const offer = choosing
            ? offeredChoice(
                input,
                placed.map(({ choice }) => choice),
                [...(yield* liveHolds(tx, [input.runnerId], now)), ...passedOver(launchJson, now)]
              )
            : undefined

          // A hold committed after the select above: the attempt waits for its next claim.
          if (choosing && offer === undefined && held === undefined) return undefined

          const timeoutMillis = launchJson?.timeoutMillis

          const claimed =
            held ??
            (yield* Effect.gen(function* () {
              const [attempt] = yield* tx
                .update(stepAttempts)
                .set({
                  ...(launchJson === null || offer === undefined
                    ? undefined
                    : { launchJson: launchedOn(launchJson, offer, placed, input.defaultHarness) }),
                  startedAt: candidate.attempt.startedAt ?? now,
                  // The budget is for running: a Step queued behind older Runs has spent none of it.
                  ...(candidate.attempt.deadlineAt !== null || timeoutMillis === undefined
                    ? undefined
                    : { deadlineAt: toDate(now.getTime() + timeoutMillis) }),
                  updatedAt: now
                })
                .where(eq(stepAttempts.id, candidate.attempt.id))
                .returning()

              const unit = yield* leaseWorkUnit(tx, candidate.unit, input, now)

              return attempt === undefined || unit === undefined ? undefined : { attempt, unit }
            }))

          if (claimed === undefined) return undefined
          const { attempt, unit } = claimed
          const launch = attempt.launchJson
          const harness = launch?.harness

          if (launch === null || harness === undefined) return undefined
          const [run] = yield* tx.select().from(runs).where(eq(runs.id, attempt.runId)).limit(1)

          if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

          const [repoBinding] =
            attempt.repoBindingId === null
              ? []
              : yield* tx.select().from(repoBindings).where(eq(repoBindings.id, attempt.repoBindingId)).limit(1)

          const handoff = yield* tx
            .select({
              attempt: stepAttempts.attempt,
              kind: workSessionUpdates.kind,
              content: workSessionUpdates.content
            })
            .from(workSessionUpdates)
            .innerJoin(stepAttempts, eq(stepAttempts.id, workSessionUpdates.stepAttemptId))
            .where(
              and(
                eq(stepAttempts.runId, attempt.runId),
                eq(stepAttempts.stepKey, attempt.stepKey),
                lte(stepAttempts.attempt, attempt.attempt)
              )
            )
            .orderBy(asc(workSessionUpdates.createdAt), asc(workSessionUpdates.id))

          const [asked] = yield* tx
            .select({ prompt: questions.prompt, answerJson: questions.answerJson })
            .from(questions)
            .where(
              and(
                eq(questions.runId, attempt.runId),
                eq(questions.stepKey, attempt.stepKey),
                isNotNull(questions.stepAttemptId)
              )
            )
            .orderBy(desc(questions.createdAt))
            .limit(1)

          const [written] = yield* tx
            .select({ sequence: transcriptEntries.sequence })
            .from(transcriptEntries)
            .where(eq(transcriptEntries.stepAttemptId, attempt.id))
            .orderBy(desc(transcriptEntries.sequence))
            .limit(1)

          const judge = isJudgement(attempt)
          const intent = judge ? undefined : yield* intentBriefIn(tx, run.id)

          const [first] = yield* tx
            .select({ baseRevision: stepAttempts.baseRevision })
            .from(stepAttempts)
            .where(and(eq(stepAttempts.runId, run.id), eq(stepAttempts.checkout, 'write')))
            .orderBy(asc(stepAttempts.createdAt), asc(stepAttempts.id))
            .limit(1)

          // A first Step with no base started from the default branch, as the Runner checks it out.
          const runBaseRevision =
            first?.baseRevision ?? (repoBinding === undefined ? undefined : `origin/${repoBinding.defaultTargetBranch}`)

          return {
            attempt,
            unit,
            launch: { ...launch, harness },
            run,
            ...(repoBinding === undefined ? undefined : { repoBinding }),
            handoff,
            // Steers are for the agents doing the Run's work; a judge or a base sync reads only its brief.
            steering: judge || isBaseSync(attempt) ? [] : yield* takeQueuedSteers(tx, attempt.runId, attempt.id),
            ...(asked === undefined
              ? undefined
              : {
                  lastQuestion: {
                    prompt: asked.prompt,
                    ...(asked.answerJson === null ? undefined : { answer: asked.answerJson.value })
                  }
                }),
            ...(written === undefined ? undefined : { transcriptSequence: written.sequence }),
            ...(intent === undefined ? undefined : { intent }),
            ...(runBaseRevision === undefined ? undefined : { runBaseRevision })
          }
        })
      )
    }).pipe(noticed),
  heartbeatAgentStep: (lease, leaseDurationSeconds, harnessStarted = false) =>
    Effect.gen(function* () {
      if ((yield* heartbeatLease(db, lease, 'agent_step', leaseDurationSeconds)).settled)
        return { settled: true, outputSubmitted: false, outputMerged: false, questionOpen: false }

      if (harnessStarted) {
        const now = yield* currentDate

        yield* db
          .update(stepAttempts)
          .set({ launchJson: sql`${stepAttempts.launchJson} || '{"harnessRan": true}'::jsonb` })
          .where(
            and(
              eq(stepAttempts.id, lease.workUnitId),
              isNotNull(stepAttempts.launchJson),
              sql`not (${stepAttempts.launchJson} ? 'harnessRan')`,
              exists(
                db
                  .select({ id: workUnits.id })
                  .from(workUnits)
                  .where(
                    and(
                      eq(workUnits.id, lease.workUnitId),
                      eq(workUnits.status, 'active'),
                      heldLeaseWhere(workUnits, claimOf(lease), now)
                    )
                  )
              )
            )
          )
      }

      const [attempt] = yield* db
        .select({
          outputSubmitted: sql<boolean>`${stepAttempts.submittedOutputJson} IS NOT NULL`,
          outputMerged: sql<boolean>`COALESCE(${stepAttempts.submittedOutputJson} ->> 'status' = 'merged', false)`,
          questionOpen: sql<boolean>`EXISTS (SELECT 1 FROM ${questions} WHERE ${questions.runId} = ${stepAttempts.runId} AND ${questions.stepAttemptId} = ${stepAttempts.id} AND ${questions.status} = 'open')`
        })
        .from(stepAttempts)
        .where(eq(stepAttempts.id, lease.workUnitId))
        .limit(1)

      return {
        settled: false,
        outputSubmitted: attempt?.outputSubmitted ?? false,
        outputMerged: attempt?.outputMerged ?? false,
        questionOpen: attempt?.questionOpen ?? false
      }
    }),
  releaseAgentStep: (lease, tokens, ranModel) =>
    Effect.andThen(
      tokens === undefined && ranModel === undefined
        ? Effect.void
        : db.transaction(tx => recordTokens(tx, lease, tokens, ranModel, redactorFor)),
      Effect.asVoid(releaseLease(db, lease, 'agent_step'))
    ),
  recordCheckpoint: (lease, checkpoint) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const attempt = yield* requireStepLease(tx, lease)

        yield* recordCheckpoint(tx, attempt, checkpoint, yield* currentDate)
      })
    ),
  resumePoint: lease =>
    Effect.gen(function* () {
      const point = yield* db.transaction(tx =>
        Effect.flatMap(requireStepLease(tx, lease), attempt => resumePoint(tx, attempt))
      )

      if (point === undefined) return undefined
      const { session, sessionFile, ...workspace } = point

      if (session === undefined || sessionFile === undefined || objects === undefined) return workspace

      const { url, headers } = yield* objects.presignGet(sessionFile.objectKey, {
        contentType: sessionFile.contentType,
        expiresIn: sessionUrlSeconds
      })

      return { ...workspace, session: { ...session, url, ...(headers === undefined ? undefined : { headers }) } }
    }),
  settledCheckpoints: teamIds => settledCheckpoints(db, teamIds, 100),
  forgetCheckpoints: (teamIds, stepAttemptIds) => forgetCheckpoints(db, teamIds, stepAttemptIds),
  pendingSteers: stepAttemptId => pendingSteers(db, stepAttemptId),
  recordSteerDelivery: input => recordSteerDelivery(db, input),
  completeAgentStep: (lease, reported) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          // A Harness that failed to start reports what it spent, but it ran no agent.
          yield* recordTokens(tx, lease, reported.tokens, reported.ranModel, redactorFor, {
            harnessRan: reported.status !== 'failed' || reported.harnessHold?.reason !== 'failed_to_start'
          })

          const [current] = yield* tx
            .select({ status: stepAttempts.status })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, lease.workUnitId))
            .limit(1)

          // Whichever settles first wins; a later report for a settled Step adds only its tokens.
          if (current !== undefined && current.status !== 'waiting') return
          const attempt = yield* requireStepLease(tx, lease)
          const now = yield* currentDate

          const outcome =
            reported.status === 'completed'
              ? reported
              : {
                  ...reported,
                  failureSummary: yield* storedFailureSummary(attempt.runId, reported.failureSummary)
                }

          const restarts = attempt.launchJson?.loginRestarts ?? 0

          if (outcome.status === 'failed' && outcome.restart !== undefined) {
            const next = nextLaunch(attempt.launchJson)

            if (next !== null && restarts < maxLoginRestarts)
              return yield* startNextAttempt(
                tx,
                { attempt, unit: yield* requireLease(tx, lease, 'agent_step') },
                clipped(
                  'The Harness lost its login while it ran, so Kitman started the Step again on a fresh login: ',
                  outcome.failureSummary
                ),
                now,
                { ...next, loginRestarts: restarts + 1 }
              )
          }

          // A login that fresh starts did not keep is refused for this Step, which passes the choice over.
          const harnessHold =
            outcome.status !== 'failed'
              ? undefined
              : outcome.restart === undefined
                ? outcome.harnessHold
                : { reason: 'login_refused' as const, scope: 'step' as const }

          // A Harness that failed to start never ran the session, so the next attempt may still resume it.
          if (outcome.status === 'failed' && harnessHold?.reason !== 'failed_to_start')
            yield* forgetFailedSessions(tx, attempt, now)

          const failureSummary =
            outcome.status === 'completed'
              ? undefined
              : outcome.status === 'failed' && outcome.restart !== undefined
                ? clipped(`The Harness lost its login again after ${restarts} fresh starts: `, outcome.failureSummary)
                : outcome.failureSummary

          if (harnessHold !== undefined && failureSummary !== undefined) {
            const unit = yield* requireLease(tx, lease, 'agent_step')

            const { reason, scope } = harnessHold
            const launched = attempt.launchJson?.harness

            // A launch that missed its deadline next to a live session of the same Harness was slow, not broken: one
            // such failure must not hold the Harness from every Step on the Runner (KIT-375).
            // ponytail: two free retries per Step, then it holds as before; count slow starts if that proves too few.
            if (
              reason === 'failed_to_start' &&
              scope !== 'step' &&
              launched !== undefined &&
              attempt.attempt < 3 &&
              (yield* harnessLiveOn(tx, lease.leaseOwnerId, launched, attempt.launchJson?.model ?? '', attempt.id, now))
            )
              return yield* startNextAttempt(
                tx,
                { attempt, unit },
                clipped(
                  `${launched} was slow to start while another of its sessions ran on this Runner, so the Step starts again without holding it: `,
                  failureSummary
                ),
                now
              )

            const held =
              scope === 'step'
                ? undefined
                : yield* holdHarness(tx, { runnerId: lease.leaseOwnerId, launch: attempt.launchJson }, harnessHold, now)

            // Another Runner may start what failed to start on this one.
            if (held !== undefined && reason === 'failed_to_start')
              return yield* startNextAttempt(tx, { attempt, unit }, heldSummary(held, failureSummary), now)

            // A choice that failed for the Step's own reason, or whose provider would not serve it, is passed over.
            const passed =
              scope === 'step' || held !== undefined ? passOver(attempt.launchJson, harnessHold, held, now) : undefined

            if (passed !== undefined) {
              const failed = `${launchedName(passed.failed)} ${holdReasons[reason]}${held === undefined ? ' for this Step' : ''}`

              const launchable = yield* launchableAt(
                tx,
                { runId: attempt.runId, launch: passed.launch },
                lease.leaseOwnerId,
                now
              )

              if (launchable === undefined || (attempt.deadlineAt !== null && launchable >= attempt.deadlineAt))
                return yield* Effect.flatMap(earlierFailures(tx, attempt), earlier =>
                  settleAgentStep(
                    tx,
                    attempt,
                    {
                      status: 'failed',
                      reason: clipped(
                        `${failed} and the Agent has no choice left, so the Step failed: `,
                        [failureSummary, ...earlier.map(summary => `Before that, ${summary}`)].join(' ')
                      )
                    },
                    now
                  )
                )

              const summary = !passed.untried
                ? clipped(
                    `${failed} and the Agent has no other choice left, so the Step waits until ${launchable.toISOString()} and tries again: `,
                    failureSummary
                  )
                : held === undefined
                  ? clipped(`${failed}, so the Step passes it over: `, failureSummary)
                  : heldSummary(held, failureSummary)

              return yield* startNextAttempt(tx, { attempt, unit }, summary, now, passed.launch)
            }
          }

          if (outcome.status !== 'completed')
            return yield* settleAgentStep(
              tx,
              attempt,
              { status: outcome.status, reason: failureSummary ?? outcome.failureSummary },
              now
            )

          const baseSync = isBaseSync(attempt)
          // The Runner runs no agent for a base sync its merge left up to date, so no Output is submitted.
          const submitted = attempt.submittedOutputJson ?? (baseSync && outcome.cleanSync === 'up_to_date' ? {} : null)

          if (submitted === null)
            return yield* settleAgentStep(
              tx,
              attempt,
              { status: 'failed', reason: 'The agent finished without submitting its Output' },
              now
            )

          yield* settleAgentStep(
            tx,
            attempt,
            {
              status: 'completed',
              output: baseSync ? withSyncReport(submitted, outcome) : submitted,
              ...(outcome.revision === undefined ? undefined : { revision: outcome.revision }),
              ...(outcome.boundary === undefined ? undefined : { boundary: outcome.boundary })
            },
            now
          )
        })
      )
      .pipe(noticed)
})

/**
 * A base sync's Output with only the Runner's catch-up report and merged target, never ones the agent wrote. A merge
 * the Runner made cleanly is already committed, so the Runner's account of it stands whatever the agent answered.
 */
const withSyncReport = (
  output: JsonValue,
  runner: { readonly catchUp?: CatchUp; readonly syncedTarget?: string; readonly cleanSync?: 'up_to_date' | 'merged' }
): JsonValue => {
  if (!RuntimeType.isJsonObject(output)) return output
  const { catchUp: _claimed, base: _claimedBase, ...answered } = output

  const clean =
    runner.cleanSync === undefined
      ? answered
      : runner.cleanSync === 'up_to_date'
        ? { status: 'up_to_date' }
        : { status: 'merged', settled: [] }

  return {
    ...clean,
    ...(runner.catchUp === undefined ? undefined : { catchUp: runner.catchUp }),
    ...(runner.syncedTarget === undefined ? undefined : { base: runner.syncedTarget })
  }
}

/** A launch on `choice`, clearing every field an earlier attempt's choice set that this one does not name. */
const withChoice = (launch: ProgramStepLaunch, choice: AgentChoice) => {
  const {
    harness: _harness,
    model: _model,
    effort: _effort,
    effortIgnored: _ignored,
    offDefault: _offDefault,
    skipped: _skipped,
    launchedChoice: _launched,
    firstPassedOver: _first,
    ranModel: _ranModel,
    harnessRan: _harnessRan,
    ...kept
  } = launch

  return { ...kept, ...choiceLaunch(choice) }
}

const launchedOn = (
  launch: ProgramStepLaunch,
  { choice, skipped }: { readonly choice: AgentChoice; readonly skipped: readonly SkippedChoice[] },
  placed: ReturnType<typeof placedStepChoices>,
  defaultHarness: string | undefined
): ProgramStepLaunch => {
  const { place, firstPassedOver: first } = firstPassedOver(launch, placed, skipped)

  return {
    ...withChoice(launch, choice),
    ...(choice.harness === defaultHarness ? undefined : { offDefault: true }),
    ...(skipped.length === 0 ? undefined : { skipped }),
    launchedChoice: place,
    ...(first === undefined ? undefined : { firstPassedOver: first })
  }
}

/** A new attempt's launch: its first choice until a Runner claims it, with nothing of the attempt before it. */
export const retryLaunch = (launch: ProgramStepLaunch | null) => (launch === null ? null : freshLaunch(launch))

const freshLaunch = (launch: ProgramStepLaunch): ProgramStepLaunch => {
  const {
    failedToStart: _failed,
    cannotServe: _refused,
    loginRestarts: _restarts,
    ...fresh
  } = withChoice(launch, firstChoice(launchChoices(launch)))

  return fresh
}

/** The next attempt of the same Step keeps the choices it passes over and how often it lost its login. */
const nextLaunch = (launch: ProgramStepLaunch | null) => {
  const next = retryLaunch(launch)

  return next === null
    ? next
    : {
        ...next,
        ...(launch?.failedToStart === undefined ? undefined : { failedToStart: launch.failedToStart }),
        ...(launch?.cannotServe === undefined ? undefined : { cannotServe: launch.cannotServe }),
        ...(launch?.loginRestarts === undefined ? undefined : { loginRestarts: launch.loginRestarts })
      }
}

/** The launch that passes over what `launch` ran on, and whether a choice is left to try. */
const passOver = (launch: ProgramStepLaunch | null, hold: HarnessHold, held: HeldHarness | undefined, now: Date) => {
  if (launch?.harness === undefined) return undefined
  const { reason } = hold
  const failed = { harness: launch.harness, model: launch.model ?? '' }
  const refused = { ...failed, ...(refusedOffDefault(launch, failed) ? { offDefault: true as const } : undefined) }
  const failedToStart = [...(launch.failedToStart ?? []), ...(reason === 'failed_to_start' ? [refused] : [])]
  const until = reason === 'out_of_quota' ? knownReset(hold, held, now) : undefined

  const cannotServe = [
    ...(launch.cannotServe ?? []).filter(each => each.harness !== failed.harness || each.model !== failed.model),
    ...(reason === 'failed_to_start'
      ? []
      : [{ ...refused, reason, ...(until === undefined ? undefined : { until: until.toISOString() }) }])
  ]

  const next = {
    ...freshLaunch(launch),
    ...(failedToStart.length === 0 ? undefined : { failedToStart }),
    ...(cannotServe.length === 0 ? undefined : { cannotServe })
  }

  return { failed, untried: hasUntriedChoice(next, now), launch: next }
}

/**
 * The model a session named as it may be stored: none when it is no bare model identifier, holds one of the Run's
 * Secrets, or Kitman cannot check it for them.
 */
const storedRanModel = (redactorFor: StoreContext['redactorFor'], runId: string, reported: string) => {
  const named = reportedModelName(reported)

  return named === undefined
    ? Effect.undefined
    : redactorFor(runId).pipe(
        Effect.match({ onFailure: () => undefined, onSuccess: redact => (redact(named) === named ? named : undefined) })
      )
}

/**
 * Adds what an attempt's Harness reported spending under `lease`, once per lease, even after the attempt settled: the
 * Work Unit keeps the lease it settled under. A report of none leaves earlier counts as they are.
 */
const recordTokens = (
  tx: Transaction,
  lease: ProgramLease,
  tokens: AttemptTokens | undefined,
  ranModel: string | undefined,
  redactorFor: StoreContext['redactorFor'],
  { harnessRan }: { readonly harnessRan: boolean } = { harnessRan: true }
) =>
  Effect.gen(function* () {
    if (tokens === undefined && ranModel === undefined) return

    // The attempt's row comes before its Work Unit in lock order.
    const [locked] = yield* tx
      .select({ runId: stepAttempts.runId })
      .from(stepAttempts)
      .where(eq(stepAttempts.id, lease.workUnitId))
      .for('update')

    const unit = yield* lockWorkUnit(tx, lease, 'agent_step')

    if (!holdsLease(unit, claimOf(lease))) return

    const model =
      ranModel === undefined || locked === undefined
        ? undefined
        : yield* storedRanModel(redactorFor, locked.runId, ranModel)

    if (model !== undefined)
      yield* tx
        .update(stepAttempts)
        .set({
          launchJson: sql`jsonb_set(${stepAttempts.launchJson}, '{ranModel}', to_jsonb(${model}::text))`
        })
        .where(and(eq(stepAttempts.id, lease.workUnitId), isNotNull(stepAttempts.launchJson)))

    // What a Runner reports spent comes only from a Harness that started, so it is the attempt's proof that its agent ran.
    if (harnessRan)
      yield* tx
        .update(stepAttempts)
        .set({ launchJson: sql`${stepAttempts.launchJson} || '{"harnessRan": true}'::jsonb` })
        .where(and(eq(stepAttempts.id, lease.workUnitId), isNotNull(stepAttempts.launchJson)))

    if (tokens === undefined) return

    yield* tx
      .update(stepAttempts)
      .set({
        tokensLease: lease.fencingToken,
        ...(tokens === 'none'
          ? { tokensReported: sql`COALESCE(${stepAttempts.tokensReported}, false)` }
          : {
              tokensReported: true,
              inputTokens: sql`COALESCE(${stepAttempts.inputTokens}, 0) + ${tokens.input}`,
              outputTokens: sql`COALESCE(${stepAttempts.outputTokens}, 0) + ${tokens.output}`,
              cachedTokens: sql`COALESCE(${stepAttempts.cachedTokens}, 0) + ${tokens.cached}`
            })
      })
      .where(
        and(
          eq(stepAttempts.id, lease.workUnitId),
          or(isNull(stepAttempts.tokensLease), sql`${stepAttempts.tokensLease} <> ${lease.fencingToken}`)
        )
      )
  })

/** A retry's own token columns, so it does not repeat what the attempt it copies spent. */
export const nothingSpent = {
  tokensReported: null,
  inputTokens: null,
  outputTokens: null,
  cachedTokens: null,
  tokensLease: null
}

export const maxAgentStepAttempts = 3

export const failedRunner = 'The Runner running this attempt stopped responding'

/** Locks a program's StepAttempt and then its Work Unit, failing unless the attempt waits and `lease` still holds it. */
export const requireStepLease = (tx: Transaction, lease: ProgramLease) =>
  Effect.gen(function* () {
    const [attempt] = yield* tx
      .select()
      .from(stepAttempts)
      .where(eq(stepAttempts.id, lease.workUnitId))
      .for('update')
      .limit(1)

    if (attempt === undefined || attempt.deferredName === null)
      return yield* new ApplicationNotFoundError('StepAttempt not found')

    if (attempt.status !== 'waiting') return yield* staleLease()
    yield* requireLease(tx, lease, 'agent_step')

    return attempt
  })

export const overdueAgentStepWhere = (now: Date) =>
  and(sql`${stepAttempts.status} = 'waiting'`, isNotNull(stepAttempts.deadlineAt), lte(stepAttempts.deadlineAt, now))

/** Fails each agent Step that ran past its time budget, ending its attempt so its Runner stops the agent. */
export const expireOverdueAgentSteps = (tx: Transaction, now: Date) =>
  Effect.gen(function* () {
    const overdue = yield* tx
      .select()
      .from(stepAttempts)
      .where(overdueAgentStepWhere(now))
      .orderBy(asc(stepAttempts.deadlineAt))
      .for('update', { skipLocked: true })
      .limit(100)

    yield* Effect.forEach(
      overdue,
      attempt => settleAgentStep(tx, attempt, { status: 'failed', reason: 'The Step ran past its time budget' }, now),
      { discard: true }
    )

    return overdue.length
  })

/** Locks the agent Steps whose leases lapsed, each followed by its Work Unit. */
export const lockExpiredAgentSteps = (tx: Transaction, now: Date) =>
  tx
    .select({ attempt: stepAttempts, unit: workUnits })
    .from(stepAttempts)
    .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
    .where(and(sql`${workUnits.kind} = 'agent_step' AND ${workUnits.status} = 'active'`, lapsedLease(now)))
    .orderBy(asc(stepAttempts.id))
    .for('update', { skipLocked: true })
    .limit(100)

/**
 * An attempt whose lease ran out lost its Runner: it fails, and a new attempt of the Step starts from the same base
 * revision, up to a limit of lost Runners, after which the Step fails.
 */
export const retryIfAbandoned = (tx: Transaction, { attempt, unit }: LeasedAgentStep, now: Date) =>
  Effect.gen(function* () {
    if (unit.leaseId === null) return { attempt, unit }

    const [lost] = yield* tx
      .select({ count: count() })
      .from(stepAttempts)
      .where(
        and(
          eq(stepAttempts.runId, attempt.runId),
          eq(stepAttempts.stepKey, attempt.stepKey),
          eq(stepAttempts.failureSummary, failedRunner)
        )
      )

    if ((lost?.count ?? 0) + 1 >= maxAgentStepAttempts) {
      yield* settleAgentStep(
        tx,
        attempt,
        { status: 'failed', reason: `${failedRunner}, and the Step ran out of attempts` },
        now
      )

      return undefined
    }

    return yield* startNextAttempt(tx, { attempt, unit }, failedRunner, now)
  })

/**
 * Fails the attempt without settling its Step, and starts the Step's next attempt from the same base revision; the
 * Step's deferred stays open for it.
 */
const startNextAttempt = (
  tx: Transaction,
  { attempt, unit }: LeasedAgentStep,
  failureSummary: string,
  now: Date,
  launchJson = nextLaunch(attempt.launchJson)
) =>
  Effect.gen(function* () {
    yield* tx
      .update(stepAttempts)
      .set({ status: 'failed', failureSummary: safeFailureSummary(failureSummary), completedAt: now, updatedAt: now })
      .where(eq(stepAttempts.id, attempt.id))
    yield* settleWorkUnit(tx, unit.id, 'failed', now)
    yield* failPendingSteers(tx, attempt.id)
    yield* tx
      .update(questions)
      .set({ status: 'cancelled', resolvedAt: now, updatedAt: now })
      .where(and(eq(questions.stepAttemptId, attempt.id), eq(questions.status, 'open')))

    const [retry] = yield* tx
      .insert(stepAttempts)
      .values({
        ...attempt,
        id: createId(),
        attempt: attempt.attempt + 1,
        launchJson,
        ...nothingSpent,
        retryOfAttemptId: attempt.id,
        status: 'waiting',
        briefJson: null,
        outputRejections: 0,
        failureSummary: null,
        submittedOutputJson: null,
        terminalIdempotencyKey: null,
        startedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now
      })
      .returning()

    if (retry === undefined) return undefined
    const wakeAt = launchJson === null ? undefined : nextReset(launchJson, now)
    const [retryUnit] = yield* insertAgentStepUnit(tx, retry, { fencingToken: unit.fencingToken, wakeAt })

    return retryUnit === undefined ? undefined : { attempt: retry, unit: retryUnit }
  })

/** How long a Harness is held when it reports no end, or an end in the past or implausibly far off. */
const defaultHoldMillis = 30 * 60_000

const longestHoldMillis = 8 * 24 * 60 * 60_000

const plausibleEnd = ({ until }: HarnessHold, now: Date) => {
  if (until === undefined) return undefined
  const end = toDate(until)

  return end > now && end.getTime() <= now.getTime() + longestHoldMillis ? end : undefined
}

const knownReset = (hold: HarnessHold, held: HeldHarness | undefined, now: Date) =>
  held === undefined
    ? plausibleEnd(hold, now)
    : held.quotaResetsAt !== null && held.quotaResetsAt > now
      ? held.quotaResetsAt
      : undefined

type HeldHarness = {
  readonly harness: string
  readonly model: string
  readonly reason: HarnessHoldReason
  readonly until: Date
  readonly quotaResetsAt: Date | null
}

/** Holds the harness and model `launch` ran on for this Runner; a hold already ending later is kept. */
/** Whether another agent Step that `harness` started with `model` holds a live lease on Runner `runnerId`, as a hold is scoped. */
const harnessLiveOn = (tx: Transaction, runnerId: string, harness: string, model: string, except: string, now: Date) =>
  tx
    .select({ id: workUnits.id })
    .from(workUnits)
    .innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
    .where(
      and(
        eq(workUnits.leaseOwnerId, runnerId),
        eq(workUnits.status, 'active'),
        gt(workUnits.leaseExpiresAt, now),
        isNotNull(stepAttempts.startedAt),
        sql`${workUnits.id} <> ${except}`,
        sql`${stepAttempts.launchJson}->>'harness' = ${harness}`,
        sql`coalesce(${stepAttempts.launchJson}->>'model', '') = ${model}`
      )
    )
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))

const holdHarness = (
  tx: Transaction,
  at: { readonly runnerId: string; readonly launch: ProgramStepLaunch | null },
  hold: HarnessHold,
  now: Date
) =>
  Effect.gen(function* () {
    const harness = at.launch?.harness

    if (harness === undefined) return undefined
    const reported = plausibleEnd(hold, now)
    const until = reported ?? toDate(now.getTime() + defaultHoldMillis)
    const quotaResetsAt = hold.reason === 'out_of_quota' ? (reported ?? null) : null

    // A refusal with no reset leaves a hold that knows its quota's alone, rather than outlast it.
    const end =
      hold.reason === 'out_of_quota' && reported === undefined
        ? sql`CASE WHEN ${gt(runnerHarnessHolds.quotaResetsAt, now)} THEN ${runnerHarnessHolds.until} ELSE excluded.until END`
        : sql`excluded.until`

    const [held] = yield* tx
      .insert(runnerHarnessHolds)
      .values({
        runnerId: at.runnerId,
        // The Runner's own Workspace: it may have run a Step of a Workspace its owner attached it to.
        workspaceId: sql`(SELECT ${runners.workspaceId} FROM ${runners} WHERE ${runners.id} = ${at.runnerId})`,
        harness,
        model: at.launch?.model ?? '',
        reason: hold.reason,
        until,
        quotaResetsAt,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: [runnerHarnessHolds.runnerId, runnerHarnessHolds.harness, runnerHarnessHolds.model],
        set: {
          reason: sql`CASE WHEN ${end} > ${runnerHarnessHolds.until} THEN excluded.reason ELSE ${runnerHarnessHolds.reason} END`,
          until: sql`greatest(${end}, ${runnerHarnessHolds.until})`,
          quotaResetsAt: sql`greatest(excluded.quota_resets_at, ${runnerHarnessHolds.quotaResetsAt})`,
          updatedAt: now
        }
      })
      .returning()

    return held satisfies HeldHarness | undefined
  })

const holdReasons: Record<HarnessHoldReason, string> = {
  out_of_quota: 'is out of quota',
  rate_limited: 'is rate limited',
  login_refused: 'had its login refused',
  failed_to_start: 'failed to start'
}

const launchedName = ({ harness, model }: { readonly harness: string; readonly model: string }) =>
  `${harness}${model === '' ? '' : ` with model ${model}`}`

/** A StepAttempt's summary holds 4000 characters, so the Runner's part is clipped to fit. */
const clipped = (prefix: string, runnerSummary: string) => `${prefix}${runnerSummary}`.slice(0, 4000)

const maxLoginRestarts = 3

/** Why the Step's earlier attempts at other choices failed, latest first; a restart on the same choice is left out. */
const earlierFailures = (
  tx: Transaction,
  attempt: { runId: string; stepKey: string; attempt: number; launchJson: { harness?: string; model?: string } | null }
) =>
  Effect.map(
    tx
      .select({ failureSummary: stepAttempts.failureSummary, launchJson: stepAttempts.launchJson })
      .from(stepAttempts)
      .where(
        and(
          eq(stepAttempts.runId, attempt.runId),
          eq(stepAttempts.stepKey, attempt.stepKey),
          lte(stepAttempts.attempt, attempt.attempt - 1),
          isNotNull(stepAttempts.failureSummary)
        )
      )
      .orderBy(desc(stepAttempts.attempt)),
    rows =>
      rows.flatMap(row =>
        row.failureSummary === null ||
        (row.launchJson?.harness === attempt.launchJson?.harness && row.launchJson?.model === attempt.launchJson?.model)
          ? []
          : [row.failureSummary]
      )
  )

const heldSummary = (held: HeldHarness, runnerSummary: string) =>
  clipped(
    `${launchedName(held)} ${holdReasons[held.reason]}, so this Runner holds it until ${held.until.toISOString()}: `,
    runnerSummary
  )
