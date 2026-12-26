import { claimRankOf, compareClaimOrder, type ClaimTurn, type RunnerCapability } from '@kitman/core/run-queue'
import { currentDate } from '@kitman/core/time'
import type { ProjectPlatform, WorkUnitClaimInput } from '@kitman/core'
import type { ResourcePool } from '@kitman/core/resource-class'
import { kitVersions, runs, runVerifications, stepAttempts, workUnits, type WorkUnitKind } from '@kitman/db'
import { and, asc, eq, getTableName, inArray, isNotNull, isNull, like, lte, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError } from '../errors'
import { judgementPrefix } from '../oversight'
import { settleAgentStep, type Transaction } from '../program-journal'
import {
  agentStepCapabilities,
  agentStepNeedColumns,
  captureNeed,
  onlineRunnersIn,
  unrunnable,
  verificationNeed,
  verificationNeedColumns,
  type WorkNeed
} from '../runner-fit'
import { offeredFinishedJudgement, offeredStep, requireStepLease } from './agent-steps'
import { offeredCapture } from './captures'
import { offeredOrchestration } from './lifecycle'
import { stepHarnesses } from './queue'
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
  queuedForSlot,
  replicaClaimTurn,
  replicaHasRoom,
  replicaLooksFull,
  runRequester,
  type ProgramLease,
  type StoreContext,
  type TeamReach
} from './shared'
import { offeredVerification, readsBaseProfile } from './verifications'

/** At most this many Work Units are recorded overdue at once, the earliest overdue first. */
const overdueRecordBatch = 200

/**
 * A kind of Work Unit, with a completed Run's Judgement apart from the agent Steps that move a Run forward, and a
 * `capture`, which launches no agent, apart from both.
 */
export type ClaimKind = WorkUnitKind | 'finished_judgement' | 'capture'

type Claimant = TeamReach & {
  readonly runnerId: string
  readonly personalOwnerUserId?: string
  readonly harnesses: readonly string[]
  readonly defaultHarness?: string
  /** Which of them start in `srt`, where the Runner reports it. */
  readonly harnessesInSrt?: readonly string[]
  readonly sandboxBackends: readonly string[]
  /** The Runner benchmarks a measure. */
  readonly measures: boolean
  /** The Runner resolves revisions. */
  readonly resolves?: boolean
  /** The Runner runs a repository's deploy script. */
  readonly deploys?: boolean
  /** The Runner reads tags for versions. */
  readonly readsVersions?: boolean
  /** The Runner compares revisions' histories. */
  readonly compares?: boolean
  /** The Runner reads and brings up Surfaces. */
  readonly bringsUpSurfaces?: boolean
  /** The Runner takes `capture` Steps. */
  readonly takesCaptures?: boolean
  /** The Runner runs a repository's commands. */
  readonly runsCommands?: boolean
  /** The Runner reads the Repository Profile at a Run's base branch head. */
  readonly readsProfiles?: boolean
  /** The Runner runs `exclusive` work alone. */
  readonly isolates?: boolean
  /** The platforms whose projects the Runner runs; Linux alone when it reports none. */
  readonly projectPlatforms?: readonly ProjectPlatform[]
  /** The Runner applies a merged change. */
  readonly appliesChanges?: boolean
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
  'resolve',
  'versions',
  'command',
  'profile',
  'isolate'
]

const capabilityOf = (claimant: Claimant): Record<VerificationCapability, boolean> => ({
  compare: claimant.compares === true,
  surfaces: claimant.bringsUpSurfaces === true,
  deploy: claimant.deploys === true,
  measure: claimant.measures,
  resolve: claimant.resolves === true,
  versions: claimant.readsVersions === true,
  command: claimant.runsCommands === true,
  profile: claimant.readsProfiles === true,
  isolate: claimant.isolates === true
})

const needsCapability: Record<VerificationCapability, SQL | undefined> = {
  compare: isNotNull(runVerifications.compareJson),
  surfaces: isNotNull(runVerifications.surfacesJson),
  deploy: isNotNull(runVerifications.deployJson),
  measure: isNotNull(runVerifications.measureJson),
  resolve: isNotNull(runVerifications.resolveJson),
  versions: isNotNull(runVerifications.versionsJson),
  command: isNotNull(runVerifications.commandJson),
  profile: readsBaseProfile,
  isolate: eq(workUnits.resourceClass, 'exclusive')
}

/** The kinds to claim, first to last, and the replica's turn that order was read on, when the order depends on it. */
export interface ClaimOrder {
  readonly kinds: readonly ClaimKind[]
  readonly turn?: ClaimTurn
}

/**
 * Claims the first of the order's kinds that gives work: one whose head another slot took a moment ago falls through to
 * the next. The order is read again each time another slot's claim passed the replica's turn on meanwhile, so racing
 * claims alternate across kinds.
 */
export const claimInOrder = <Work>(
  order: Effect.Effect<ClaimOrder, Error>,
  claim: (kind: ClaimKind, turn: ClaimTurn | undefined) => Effect.Effect<Work | undefined, Error>
) =>
  Effect.gen(function* () {
    const { kinds, turn } = yield* order

    for (const kind of kinds) {
      const work = yield* claim(kind, turn)

      if (work !== undefined) return { kinds, work }
    }

    return { kinds, work: undefined }
  }).pipe(Effect.retry({ while: error => error instanceof ClaimTurnPassed }))

export interface ClaimOrderStore {
  /**
   * What to claim, in turn, for a slot of `pool` on this Runner: the kind of the first work in the claim order (`compareClaimOrder`)
   * comes first, whatever the kind, and a completed Run's Judgement after all that moves a Run forward. A lease the
   * claim already holds, from a retry, is the only kind: claiming anything else would take a second Work Unit for the
   * slot, and it comes back whatever pool it is in. With `heldOnly` there is no other. With `resolveOnly` the only work
   * is a `resolveRevisions` Step, and with `deployOnly` a deploy to a target that names the Runner. Claim by it with
   * `claimInOrder`.
   */
  readonly claimOrder: (
    input: Claimant &
      Pick<WorkUnitClaimInput, 'pool'> & {
        readonly runnerReplicaId: string
        readonly idempotencyKey: string
        readonly heldOnly?: boolean | undefined
        readonly resolveOnly?: boolean | undefined
        readonly deployOnly?: boolean | undefined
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
   * Records when queued work went past its overdue bound, as `claimOverdueSince` reads it now, so its place among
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
}

const yieldedReason = 'It gave its Runner slot to a Run still working'

const units = (q: Pick<Transaction, 'select'>, now: Date) =>
  q
    .select({
      kind: workUnits.kind,
      claimRank: workUnits.claimRank,
      ships: claimShips,
      urgency: claimUrgency(now),
      overdueSince: claimOverdueSince(now),
      overdueRecorded: claimOverdueRecorded,
      priority: claimPriority,
      rootRunCreatedAt: workUnits.rootRunCreatedAt,
      createdAt: workUnits.createdAt,
      id: workUnits.id
    })
    .from(workUnits)

const oldest = (q: Pick<Transaction, 'select'>, now: Date, turn: ClaimTurn, where: SQL | undefined) =>
  units(q, now)
    .where(where)
    .orderBy(...claimOrderBy(now, turn))
    .limit(1)

const oldestStep = (q: Pick<Transaction, 'select'>, now: Date, turn: ClaimTurn, where: SQL | undefined) =>
  units(q, now)
    .innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
    .where(where)
    .orderBy(...claimOrderBy(now, turn))
    .limit(1)

/** The first Work Unit of each kind that moves a Run forward and that a slot of `pool` on this Runner can claim. */
const liveHeads = (
  q: Pick<Transaction, 'select'>,
  input: Claimant & { readonly pool: ResourcePool },
  now: Date,
  turn: ClaimTurn
) =>
  Effect.all([
    input.pool === 'io' ? oldest(q, now, turn, offeredOrchestration(q, input, now)) : Effect.succeed([]),
    oldestStep(q, now, turn, offeredStep(q, input, now)),
    input.takesCaptures === true && input.pool === 'io'
      ? Effect.map(oldestStep(q, now, turn, offeredCapture(q, input, now)), heads =>
          heads.map(head => ({ ...head, kind: 'capture' as const }))
        )
      : Effect.succeed([]),
    oldest(q, now, turn, offeredVerification(q, input, now))
  ])

export const claimOrderStore = ({ db, noticed }: StoreContext): ClaimOrderStore => ({
  claimOrder: input =>
    Effect.gen(function* () {
      const now = input.now ?? (yield* currentDate)

      const [held] = yield* db
        .select({ kind: workUnits.kind, captures: sql<boolean>`${stepAttempts.captureJson} IS NOT NULL` })
        .from(workUnits)
        .leftJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
        .where(heldByClaim(input, now))
        .limit(1)

      if (held !== undefined) return { kinds: [held.captures ? 'capture' : held.kind] }

      if (input.heldOnly === true) return { kinds: [] }

      const turn = yield* replicaClaimTurn(db, input.runnerReplicaId, input.pool)

      if (asksBesideSlots(input))
        return { kinds: (yield* oldest(db, now, turn, offeredVerification(db, input, now))).map(head => head.kind) }

      const [[orchestration, step, capture, verification], judgement] = yield* Effect.all([
        liveHeads(db, input, now, turn),
        input.pool === 'io' ? oldestStep(db, now, turn, offeredFinishedJudgement(db, input, now)) : Effect.succeed([])
      ])

      const heads = [...orchestration, ...step, ...capture, ...verification]
        .map(head => ({ ...head, rank: claimRankOf(head.claimRank, head.ships) }))
        .toSorted((a, b) => compareClaimOrder(a, b, turn))

      const kinds: readonly ClaimKind[] = heads.map(head => head.kind)

      return { kinds: judgement.length > 0 ? [...kinds, 'finished_judgement'] : kinds, turn }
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
        runId: workUnits.runId,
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
                      runsCommands: true,
                      readsProfiles: true,
                      isolates: true
                    },
                    now
                  ),
                  or(...lacked.map(capability => needsCapability[capability]))
                )
              )
              .orderBy(...claimOrderBy(now, 'overdue'))
              .limit(20)

      const steps =
        claimant.appliesChanges === true && claimant.bringsUpSurfaces === true && claimant.readsProfiles === true
          ? []
          : yield* db
              .select({
                ...unitColumns,
                step: stepAttempts.stepKey,
                harnesses: stepHarnesses,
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
                    { ...claimant, appliesChanges: true, bringsUpSurfaces: true, readsProfiles: true },
                    now
                  ),
                  or(
                    claimant.appliesChanges === true ? undefined : agentStepNeedColumns.appliesChange,
                    claimant.bringsUpSurfaces === true ? undefined : agentStepNeedColumns.usesSurfaces,
                    claimant.readsProfiles === true ? undefined : agentStepNeedColumns.inRepository
                  )
                )
              )
              .orderBy(...claimOrderBy(now, 'overdue'))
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
              .orderBy(...claimOrderBy(now, 'overdue'))
              .limit(20)

      const waiting = [
        ...captures.map(capture => ({ ...capture, need: captureNeed })),
        ...steps.map(({ harnesses, sandbox, appliesChange, usesSurfaces, inRepository, stepPlatform, ...step }) => ({
          ...step,
          need: {
            kind: 'agent_step',
            harnesses: harnesses ?? [null],
            sandbox,
            capabilities: agentStepCapabilities({ appliesChange, usesSurfaces, inRepository }),
            projectPlatform: stepPlatform
          } satisfies WorkNeed
        })),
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
          .select({ id: workUnits.id, at: sql<string>`(${claimOverdueSince(now)})::text` })
          .from(workUnits)
          .innerJoin(runs, eq(runs.id, workUnits.runId))
          .where(
            and(
              isNull(workUnits.overdueSince),
              queuedForSlot(getTableName(workUnits), getTableName(runs), now),
              isNotNull(claimOverdueSince(now))
            )
          )
          .orderBy(asc(claimOverdueSince(now)), asc(workUnits.id))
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
    }).pipe(noticed)
})
