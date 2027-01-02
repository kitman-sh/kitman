import { claimRankOf, compareClaimOrder, type ClaimTurn, type RunnerCapability } from '@kitman/core/run-queue'
import { currentDate } from '@kitman/core/time'
import {
  loginNeeds,
  type BuildArchitecture,
  type HarnessProviders,
  type HeldBackWork,
  type ProjectPlatform,
  type VmLogins,
  type WorkUnitClaimInput
} from '@kitman/core'
import { resourcePool, type ResourcePool } from '@kitman/core/resource-class'
import {
  experiments,
  kitVersions,
  runs,
  runVerifications,
  stepAttempts,
  workUnits,
  type WorkUnitKind
} from '@kitman/db'
import { and, asc, eq, inArray, isNotNull, isNull, like, lte, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from '../errors'
import { experimentSideAttemptYieldedReason, experimentStepPrefix } from '../experiment-side-attempts'
import { judgementPrefix } from '../oversight'
import { settleAgentStep, type Transaction } from '../program-journal'
import {
  agentStepCapabilities,
  agentStepNeedColumns,
  agentStepRunSandbox,
  captureNeed,
  onlineRunnersIn,
  unrunnable,
  verificationNeed,
  verificationNeedColumns,
  type WorkNeed
} from '../runner-fit'
import {
  offeredExperimentSideAttempt,
  offeredFinishedJudgement,
  offeredStep,
  requireStepLease,
  takesAgain
} from './agent-steps'
import { offeredCapture } from './captures'
import { type EnvironmentClaim, WorkHeldBack } from './environment-room'
import { offeredOrchestration } from './lifecycle'
import { launchable } from './queue'
import {
  asksBesideSlots,
  claimOrderBy,
  claimOverdueRecorded,
  claimOverdueSince,
  claimPriority,
  claimShips,
  claimUrgency,
  ClaimTurnPassed,
  heldByClaim,
  passedBounds,
  replicaClaimTurn,
  replicaHasRoom,
  replicaLooksFull,
  runRequester,
  type ClaimScope,
  type ProgramLease,
  type StoreContext,
  type TeamReach
} from './shared'
import { offeredVerification, readsBaseProfile } from './verifications'

/** At most this many Work Units are recorded overdue at once, the earliest overdue first. */
const overdueRecordBatch = 200

/**
 * A kind of Work Unit, with a completed Run's Judgement and Experiment side attempts apart from live work, and a
 * `capture`, which launches no agent, apart from all three.
 */
export type ClaimKind =
  | Exclude<WorkUnitKind, 'embedding'>
  | 'finished_judgement'
  | 'capture'
  | 'experiment_side_attempt'

type Claimant = TeamReach &
  Omit<EnvironmentClaim, 'freeMemoryMib'> & {
    readonly runnerId: string
    readonly personalOwnerUserId?: string
    readonly harnesses: readonly string[]
    readonly defaultHarness?: string
    /** Which of them start in `srt`, where the Runner reports it. */
    readonly harnessesInSrt?: readonly string[]
    readonly harnessProviders?: HarnessProviders
    readonly vmLogins?: VmLogins | undefined
    readonly sandboxBackends: readonly string[]
    /** The Runner benchmarks a measure. */
    readonly measures: boolean
    /** The Runner resolves revisions. */
    readonly resolves?: boolean
    /** The Runner runs a repository's deploy script. */
    readonly deploys?: boolean
    /** The Runner claims every deploy beside its slots, so none of them is offered one. */
    readonly deploysBesideSlots?: boolean
    /** The Runner reads tags for versions. */
    readonly readsVersions?: boolean
    /** The Runner compares revisions' histories. */
    readonly compares?: boolean
    /** The Runner reads and brings up Surfaces. */
    readonly bringsUpSurfaces?: boolean
    /** The Runner takes `capture` Steps. */
    readonly takesCaptures?: boolean
    /** The Runner reads what a change does to the Repository Profile. */
    readonly readsProfileChanges?: boolean
    /** The Runner reads what a release tag builds. */
    readonly readsReleaseBuilds?: boolean
    /** The Runner runs a repository's commands. */
    readonly runsCommands?: boolean
    /** The Runner reads the Repository Profile at a Run's base branch head. */
    readonly readsProfiles?: boolean
    /** The Runner runs `exclusive` work alone. */
    readonly isolates?: boolean
    /** The platforms whose projects the Runner runs; Linux alone when it reports none. */
    readonly projectPlatforms?: readonly ProjectPlatform[]
    /** The architecture the Runner reports Docker builds on. */
    readonly buildArchitecture?: BuildArchitecture
    /** The Runner applies a merged change. */
    readonly appliesChanges?: boolean
    /** The Runner pushes finished work held for a person. */
    readonly pushesFinishedWork?: boolean
    readonly now?: Date
  }

/** Work a Runner reaches but cannot run, for want of a capability no online Runner that reaches it has. */
export interface WorkWaitingOnRunner {
  readonly workUnitId: string
  readonly runId: string
  readonly step: string
  /** The capability this Runner lacks. */
  readonly capability: RunnerCapability
  /** Why no online Runner can run it, naming the Runners that reach it. */
  readonly why: string
}

type VerificationCapability = Exclude<
  RunnerCapability,
  'applyChange' | 'deployBesideSlots' | 'deployFromRelease' | 'deploySecrets'
>

const VerificationCapabilities: readonly VerificationCapability[] = [
  'compare',
  'surfaces',
  'deploy',
  'measure',
  'releaseBuild',
  'resolve',
  'versions',
  'command',
  'profile',
  'profileChange',
  'isolate',
  'finishedWork'
]

const capabilityOf = (claimant: Claimant): Record<VerificationCapability, boolean> => ({
  compare: claimant.compares === true,
  surfaces: claimant.bringsUpSurfaces === true,
  deploy: claimant.deploys === true,
  measure: claimant.measures,
  releaseBuild: claimant.readsReleaseBuilds === true,
  resolve: claimant.resolves === true,
  versions: claimant.readsVersions === true,
  command: claimant.runsCommands === true,
  profile: claimant.readsProfiles === true,
  profileChange: claimant.readsProfileChanges === true,
  isolate: claimant.isolates === true,
  finishedWork: claimant.pushesFinishedWork === true
})

const needsCapability: Record<VerificationCapability, SQL | undefined> = {
  compare: isNotNull(runVerifications.compareJson),
  surfaces: isNotNull(runVerifications.surfacesJson),
  deploy: isNotNull(runVerifications.deployJson),
  measure: isNotNull(runVerifications.measureJson),
  releaseBuild: isNotNull(runVerifications.releaseBuildJson),
  resolve: isNotNull(runVerifications.resolveJson),
  versions: isNotNull(runVerifications.versionsJson),
  command: isNotNull(runVerifications.commandJson),
  profile: readsBaseProfile,
  profileChange: isNotNull(runVerifications.profileChangeJson),
  isolate: eq(workUnits.resourceClass, 'exclusive'),
  finishedWork: isNotNull(runVerifications.heldWorkJson)
}

/** The kinds to claim, first to last, and the replica's turn that order was read on, when the order depends on it. */
export interface ClaimOrder {
  readonly kinds: readonly ClaimKind[]
  readonly turn?: ClaimTurn
}

/** How each kind is claimed: on the turn its order was read, and with `withoutEnvironments` once work was held back. */
export type ClaimPass = Pick<EnvironmentClaim, 'withoutEnvironments'> & { readonly turn: ClaimTurn | undefined }

/**
 * Claims the first of the order's kinds that gives work: one whose head another slot took a moment ago falls through to
 * the next. The order is read again each time another slot's claim passed the replica's turn on meanwhile, so racing
 * claims alternate across kinds. Once the first work that needs an Environment does not fit, nothing that needs one goes
 * past it: the claim starts over without any, and `heldBack` says for what.
 */
export const claimInOrder = <Work>(
  order: (pass: Pick<ClaimPass, 'withoutEnvironments'>) => Effect.Effect<ClaimOrder, Error>,
  claim: (kind: ClaimKind, pass: ClaimPass) => Effect.Effect<Work | undefined, Error>
) => {
  const claimed = (heldBack?: HeldBackWork) =>
    Effect.gen(function* () {
      const withoutEnvironments = heldBack !== undefined
      const { kinds, turn } = yield* order({ withoutEnvironments })

      for (const kind of kinds) {
        const work = yield* claim(kind, { turn, withoutEnvironments })

        if (work !== undefined) return { kinds, work, heldBack }
      }

      return { kinds, work: undefined, heldBack }
    }).pipe(Effect.retry({ while: error => error instanceof ClaimTurnPassed }))

  return claimed().pipe(
    Effect.catchIf(
      error => error instanceof WorkHeldBack,
      ({ heldBack }) => claimed(heldBack)
    )
  )
}

export interface ClaimOrderStore {
  /**
   * What to claim, in turn, for a slot of `pool` on this Runner: the kind of the first work in the claim order (`compareClaimOrder`)
   * comes first, whatever the kind, and a completed Run's Judgement after all that moves a Run forward. A lease the
   * claim already holds, from a retry, is the only kind: claiming anything else would take a second Work Unit for the
   * slot, and it comes back whatever pool it is in. With `heldOnly` there is no other. With `resolveOnly` the only work
   * is a `resolveRevisions` or `releaseBuild` Step, with `deployOnly` a deploy to a target that names the Runner, and with
   * `unnamedDeployOnly` one to a target that names none. With `withoutChecks` no verify Step, measure or command but
   * `deploy` and those of `carriesOn` is among it, and with `withoutEnvironments` nothing else that needs an Environment
   * either. With `withoutPrograms` no Run's program is among it, and with `withoutAgents` no agent Step that needs an
   * Environment but those of `carriesOn`. Claim by it with `claimInOrder`.
   */
  readonly claimOrder: (
    input: Claimant &
      Pick<WorkUnitClaimInput, 'pool'> & {
        readonly runnerReplicaId: string
        readonly idempotencyKey: string
        readonly heldOnly?: boolean | undefined
        readonly resolveOnly?: boolean | undefined
        readonly deployOnly?: boolean | undefined
        readonly unnamedDeployOnly?: boolean | undefined
        readonly withoutChecks?: boolean | undefined
        readonly withoutPrograms?: boolean | undefined
        readonly withoutAgents?: boolean | undefined
        readonly carriesOn?: readonly string[] | undefined
        readonly capacitySlot?: string | undefined
      }
  ) => Effect.Effect<ClaimOrder, Error>
  /**
   * The work this Runner would be offered if it had every capability, that needs one it lacks and that no online Runner
   * can run: what waits on its version, the oldest 20 of each kind in the claim order. None for a Runner with every capability.
   */
  readonly workWaitingOnRunner: (claimant: Claimant) => Effect.Effect<readonly WorkWaitingOnRunner[], Error>
  /** Whether the replica's live leases fill every slot of `pool` it reported, so that pool is offered no new work. */
  readonly replicaFull: (runnerReplicaId: string, pool: ResourcePool) => Effect.Effect<boolean, Error>
  /**
   * Records when queued work went past its overdue bound, as `passedBounds` reads it now, so its place among
   * overdue work holds however its bound moves after. How many Work Units it recorded.
   */
  readonly recordOverdueWork: (now?: Date) => Effect.Effect<number, Error>
  /**
   * Cancels the completed Run's Judgement `lease` holds when its replica has no io slot left and io work that
   * moves a Run forward waits for this Runner, so that work takes the slot. True when it was canceled. `claimant` is
   * read only for such a Judgement.
   */
  readonly yieldFinishedJudgement: (
    lease: ProgramLease,
    claimant: Effect.Effect<Claimant, Error>
  ) => Effect.Effect<boolean, Error>
  /**
   * Cancels the running Experiment side attempt `lease` holds when its replica has no free slot in its pool and live
   * work waits for this Runner. The cancelled attempt ends `yielded` (overhead tokens recorded, never counted in a pair)
   * and a new attempt for the same pair element is queued unless the Experiment has stopped. True when it was yielded.
   */
  readonly yieldExperimentSideAttempt: (
    lease: ProgramLease,
    claimant: Effect.Effect<Claimant, Error>
  ) => Effect.Effect<boolean, Error>
}

const yieldedReason = 'It gave its Runner slot to a Run still working'

const overdueSinceName = 'claim_overdue_since'

const units = (q: Pick<Transaction, 'select'>, scope: ClaimScope, now: Date) =>
  q
    .select({
      kind: sql<Exclude<WorkUnitKind, 'embedding'>>`${workUnits.kind}`.as('kind'),
      claimRank: workUnits.claimRank,
      ships: claimShips,
      urgency: claimUrgency(now),
      overdueSince: claimOverdueSince(now, scope).as(overdueSinceName),
      overdueRecorded: claimOverdueRecorded,
      priority: claimPriority,
      rootRunCreatedAt: workUnits.rootRunCreatedAt,
      createdAt: workUnits.createdAt,
      id: workUnits.id
    })
    .from(workUnits)

/** The order of `units`, by the `overdueSince` they select. */
const unitsOrderBy = (now: Date, turn: ClaimTurn) => claimOrderBy(now, turn, sql.raw(overdueSinceName))

const oldest = (
  q: Pick<Transaction, 'select'>,
  scope: ClaimScope,
  now: Date,
  turn: ClaimTurn,
  where: SQL | undefined
) =>
  units(q, scope, now)
    .where(where)
    .orderBy(...unitsOrderBy(now, turn))
    .limit(1)

const oldestStep = (
  q: Pick<Transaction, 'select'>,
  scope: ClaimScope,
  now: Date,
  turn: ClaimTurn,
  where: SQL | undefined
) =>
  units(q, scope, now)
    .innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
    .where(where)
    .orderBy(...unitsOrderBy(now, turn))
    .limit(1)

/** The first Work Unit of each kind that moves a Run forward and that a slot of `pool` on this Runner can claim. */
const liveHeads = (
  q: Pick<Transaction, 'select'>,
  input: Claimant & {
    readonly pool: ResourcePool
    readonly withoutChecks?: boolean | undefined
    readonly withoutPrograms?: boolean | undefined
    readonly withoutAgents?: boolean | undefined
    readonly carriesOn?: readonly string[] | undefined
  },
  now: Date,
  turn: ClaimTurn
) =>
  Effect.all([
    input.pool === 'io' && input.withoutPrograms !== true
      ? oldest(q, input, now, turn, offeredOrchestration(q, input, now))
      : Effect.succeed([]),
    oldestStep(q, input, now, turn, offeredStep(q, input, now)),
    input.takesCaptures === true && input.pool === 'io'
      ? Effect.map(oldestStep(q, input, now, turn, offeredCapture(q, input, now)), heads =>
          heads.map(head => ({ ...head, kind: 'capture' as const }))
        )
      : Effect.succeed([]),
    oldest(q, input, now, turn, offeredVerification(q, input, now))
  ])

export const claimOrderStore = ({ db, noticed }: StoreContext): ClaimOrderStore => ({
  claimOrder: input =>
    Effect.gen(function* () {
      const now = input.now ?? (yield* currentDate)

      const [held] = yield* db
        .select({
          kind: sql<Exclude<WorkUnitKind, 'embedding'>>`${workUnits.kind}`.as('kind'),
          captures: sql<boolean>`${stepAttempts.captureJson} IS NOT NULL`
        })
        .from(workUnits)
        .leftJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
        .where(and(heldByClaim(input, now), sql`${workUnits.kind} <> 'embedding'`))
        .limit(1)

      if (held !== undefined) return { kinds: [held.captures ? 'capture' : held.kind] }

      if (input.heldOnly === true) return { kinds: [] }

      const turn = yield* replicaClaimTurn(db, input.runnerReplicaId, input.pool)

      if (asksBesideSlots(input))
        return {
          kinds: (yield* oldest(db, input, now, turn, offeredVerification(db, input, now))).map(head => head.kind)
        }

      const [[orchestration, step, capture, verification], judgement, sideAttempt] = yield* Effect.all([
        liveHeads(db, input, now, turn),
        input.pool === 'io'
          ? oldestStep(db, input, now, turn, offeredFinishedJudgement(db, input, now))
          : Effect.succeed([]),
        // Plain FIFO (createdAt, id) ignores Runner Priority even among competing side attempts.
        db
          .select({ kind: sql<Exclude<WorkUnitKind, 'embedding'>>`${workUnits.kind}`.as('kind') })
          .from(workUnits)
          .innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
          .where(offeredExperimentSideAttempt(db, input, now))
          .orderBy(asc(workUnits.createdAt), asc(workUnits.id))
          .limit(1)
      ])

      const heads = [...orchestration, ...step, ...capture, ...verification]
        .map(head => ({ ...head, rank: claimRankOf(head.claimRank, head.ships) }))
        .toSorted((a, b) => compareClaimOrder(a, b, turn))

      // Its agent works on in an Environment here, and goes to another Runner unless this one takes it in time.
      const [takenAgain] =
        input.carriesOn === undefined || input.carriesOn.length === 0
          ? []
          : yield* oldestStep(db, input, now, turn, and(offeredStep(db, input, now), takesAgain(input, now)))

      const kinds: readonly ClaimKind[] = [
        ...new Set([...(takenAgain === undefined ? [] : [takenAgain]), ...heads].map(head => head.kind))
      ]

      return {
        kinds: [
          ...kinds,
          ...(judgement.length > 0 ? (['finished_judgement'] as const) : []),
          ...(sideAttempt.length > 0 ? (['experiment_side_attempt'] as const) : [])
        ],
        turn
      }
    }),
  replicaFull: (runnerReplicaId, pool) =>
    Effect.flatMap(currentDate, now => replicaLooksFull(db, { runnerReplicaId, pool }, now)),
  workWaitingOnRunner: claimant =>
    Effect.gen(function* () {
      const has = capabilityOf(claimant)
      const lacked = VerificationCapabilities.filter(capability => !has[capability])
      const now = claimant.now ?? (yield* currentDate)

      const unitColumns = {
        id: workUnits.id,
        runId: runs.id,
        workspaceId: workUnits.workspaceId,
        teamId: workUnits.teamId,
        devFor: kitVersions.deployedForUserId,
        devStatus: kitVersions.status
      }

      const verifications =
        lacked.length === 0
          ? []
          : yield* db
              .select({ ...unitColumns, step: runVerifications.step, ...verificationNeedColumns })
              .from(workUnits)
              .innerJoin(runVerifications, eq(runVerifications.id, workUnits.id))
              .innerJoin(runs, eq(runs.id, workUnits.runId))
              .leftJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
              .where(
                and(
                  offeredVerification(
                    db,
                    {
                      ...claimant,
                      measures: true,
                      resolves: true,
                      deploys: true,
                      readsVersions: true,
                      compares: true,
                      bringsUpSurfaces: true,
                      readsProfileChanges: true,
                      readsReleaseBuilds: true,
                      runsCommands: true,
                      readsProfiles: true,
                      isolates: true,
                      pushesFinishedWork: true
                    },
                    now
                  ),
                  or(...lacked.map(capability => needsCapability[capability]))
                )
              )
              .orderBy(...claimOrderBy(now, 'overdue', claimOverdueSince(now, claimant)))
              .limit(20)

      const steps =
        claimant.appliesChanges === true &&
        claimant.bringsUpSurfaces === true &&
        claimant.pushesFinishedWork === true &&
        claimant.readsProfiles === true
          ? []
          : yield* db
              .select({
                ...unitColumns,
                step: stepAttempts.stepKey,
                choices: launchable,
                sandbox: sql<string | null>`${stepAttempts.launchJson}->>'sandbox'`,
                ...agentStepNeedColumns,
                requestedByUserId: runRequester
              })
              .from(workUnits)
              .innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
              .innerJoin(runs, eq(runs.id, workUnits.runId))
              .leftJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
              .where(
                and(
                  offeredStep(
                    db,
                    {
                      ...claimant,
                      appliesChanges: true,
                      bringsUpSurfaces: true,
                      pushesFinishedWork: true,
                      readsProfiles: true
                    },
                    now
                  ),
                  or(
                    claimant.appliesChanges === true ? undefined : agentStepNeedColumns.appliesChange,
                    claimant.bringsUpSurfaces === true ? undefined : agentStepNeedColumns.usesSurfaces,
                    claimant.pushesFinishedWork === true ? undefined : agentStepNeedColumns.finishedWork,
                    claimant.readsProfiles === true ? undefined : agentStepNeedColumns.inRepository
                  )
                )
              )
              .orderBy(...claimOrderBy(now, 'overdue', claimOverdueSince(now, claimant)))
              .limit(20)

      const captures =
        claimant.bringsUpSurfaces === true
          ? []
          : yield* db
              .select({ ...unitColumns, step: stepAttempts.stepKey, requestedByUserId: runRequester })
              .from(workUnits)
              .innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
              .innerJoin(runs, eq(runs.id, workUnits.runId))
              .leftJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
              .where(offeredCapture(db, { ...claimant, takesCaptures: true }, now))
              .orderBy(...claimOrderBy(now, 'overdue', claimOverdueSince(now, claimant)))
              .limit(20)

      const waiting = [
        ...captures.map(capture => ({ ...capture, need: captureNeed })),
        ...steps.map(
          ({
            choices,
            sandbox,
            appliesChange,
            usesSurfaces,
            finishedWork,
            onSubscription,
            inRepository,
            stepPlatform,
            runSandbox,
            secrets,
            subscriptionsBlockedBy,
            ...step
          }) => ({
            ...step,
            need: {
              kind: 'agent_step',
              choices,
              sandbox,
              capabilities: agentStepCapabilities({ appliesChange, usesSurfaces, finishedWork, inRepository }),
              projectPlatform: stepPlatform,
              ...agentStepRunSandbox({ finishedWork, onSubscription, sandbox, stepPlatform, runSandbox }),
              ...loginNeeds({
                requestedByUserId: step.requestedByUserId,
                secrets,
                finishedWork,
                sandbox,
                subscriptionsBlockedBy
              })
            } satisfies WorkNeed
          })
        ),
        ...verifications.map(row => ({ ...row, need: verificationNeed(row) }))
      ]

      const onlineIn = yield* onlineRunnersIn(db, waiting, now)

      return waiting.flatMap(work => {
        const fit = unrunnable(
          onlineIn.get(work.workspaceId) ?? [],
          { ...work, heldFor: work.devStatus === 'dev' ? work.devFor : null },
          work.need
        )

        const lack = fit?.lacking.find(runner => runner.runnerId === claimant.runnerId)?.lack

        return fit === undefined || lack?.kind !== 'capability'
          ? []
          : [{ workUnitId: work.id, runId: work.runId, step: work.step, capability: lack.capability, why: fit.why }]
      })
    }),
  recordOverdueWork: candidateNow =>
    Effect.gen(function* () {
      const now = candidateNow ?? (yield* currentDate)

      const recordBatch = Effect.gen(function* () {
        // Read without a lock: claims skip locked rows, and would pass over the overdue work at the head of the queue.
        const due = yield* db
          .select({ id: sql<string>`passed.id`, at: sql<string>`passed.at::text` })
          .from(sql`${passedBounds(now)} AS passed`)
          .where(sql`passed.queued`)
          .orderBy(sql`passed.at`, sql`passed.id`)
          .limit(overdueRecordBatch)

        if (due.length === 0) return { due: 0, recorded: 0 }

        const unrecorded = db
          .select({ id: workUnits.id })
          .from(workUnits)
          .where(
            and(
              inArray(
                workUnits.id,
                due.map(({ id }) => id)
              ),
              eq(workUnits.status, 'active'),
              isNull(workUnits.overdueSince),
              or(isNull(workUnits.leaseExpiresAt), lte(workUnits.leaseExpiresAt, now))
            )
          )
          .orderBy(asc(workUnits.id))
          .for('update', { skipLocked: true })

        const recorded = yield* db
          .update(workUnits)
          .set({
            overdueSince: sql`CASE ${workUnits.id} ${sql.join(
              due.map(({ id, at }) => sql`WHEN ${id} THEN ${at}::timestamp`),
              sql` `
            )} END`
          })
          .where(inArray(workUnits.id, unrecorded))
          .returning({ id: workUnits.id })

        return { due: due.length, recorded: recorded.length }
      })

      let total = 0

      for (;;) {
        const batch = yield* recordBatch
        total += batch.recorded

        if (batch.due < overdueRecordBatch || batch.recorded === 0) return total
      }
    }).pipe(noticed),
  yieldFinishedJudgement: (lease, claimant) =>
    Effect.gen(function* () {
      // Read without a lock: nearly every agent Step heartbeating here is not a completed Run's Judgement.
      const [judging] = yield* db
        .select({ id: stepAttempts.id })
        .from(stepAttempts)
        .innerJoin(runs, eq(runs.id, stepAttempts.runId))
        .where(
          and(
            eq(stepAttempts.id, lease.workUnitId),
            eq(stepAttempts.status, 'waiting'),
            like(stepAttempts.deferredName, `${judgementPrefix}%`),
            eq(runs.status, 'completed')
          )
        )
        .limit(1)

      if (judging === undefined) return false
      // A Judgement takes an io slot, so only io work could use the one it frees.
      const input = { ...(yield* claimant), pool: 'io' as const }
      const now = input.now ?? (yield* currentDate)

      return yield* db.transaction(tx =>
        Effect.gen(function* () {
          if (yield* replicaHasRoom(tx, { runnerReplicaId: lease.runnerReplicaId, pool: 'io' }, now)) return false

          if ((yield* liveHeads(tx, input, now, 'overdue')).every(heads => heads.length === 0)) return false

          // It may have settled since the read above; the heartbeat then says so.
          const attempt = yield* requireStepLease(tx, lease).pipe(
            Effect.catchIf(
              error => error instanceof ApplicationError && error.code === 'stale_lease',
              () => Effect.undefined
            )
          )

          if (attempt === undefined) return false

          yield* settleAgentStep(tx, attempt, { status: 'canceled', reason: yieldedReason }, now)

          return true
        })
      )
    }).pipe(noticed),
  yieldExperimentSideAttempt: (lease, claimant) =>
    Effect.gen(function* () {
      // Read without a lock: nearly every heartbeating agent Step is not an Experiment side attempt.
      const [side] = yield* db
        .select({
          id: stepAttempts.id,
          resourceClass: workUnits.resourceClass,
          experimentId: sql<string | null>`${stepAttempts.launchJson}->'experimentSide'->>'experimentId'`,
          workspaceId: stepAttempts.workspaceId
        })
        .from(stepAttempts)
        .innerJoin(workUnits, eq(workUnits.id, stepAttempts.id))
        .where(
          and(
            eq(stepAttempts.id, lease.workUnitId),
            eq(stepAttempts.status, 'waiting'),
            like(stepAttempts.deferredName, `${experimentStepPrefix}%`)
          )
        )
        .limit(1)

      if (side === undefined) return false
      const pool = resourcePool(side.resourceClass)
      const input = { ...(yield* claimant), pool }
      const now = input.now ?? (yield* currentDate)

      return yield* db.transaction(tx =>
        Effect.gen(function* () {
          if (yield* replicaHasRoom(tx, { runnerReplicaId: lease.runnerReplicaId, pool }, now)) return false

          if ((yield* liveHeads(tx, input, now, 'overdue')).every(heads => heads.length === 0)) return false

          // Lock the Experiment before the StepAttempt/WorkUnit to match stopExperiment's lock order.
          if (side.experimentId !== null)
            yield* tx
              .select({ id: experiments.id })
              .from(experiments)
              .where(and(eq(experiments.id, side.experimentId), eq(experiments.workspaceId, side.workspaceId)))
              .for('no key update')
              .limit(1)

          const attempt = yield* requireStepLease(tx, lease).pipe(
            Effect.catchIf(
              error => error instanceof ApplicationError && error.code === 'stale_lease',
              () => Effect.undefined
            )
          )

          if (attempt === undefined) return false

          yield* settleAgentStep(
            tx,
            attempt,
            { status: 'canceled', reason: experimentSideAttemptYieldedReason, yielded: true },
            now
          )

          return true
        })
      )
    }).pipe(noticed)
})
