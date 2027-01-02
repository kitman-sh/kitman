import {
  createId,
  safeFailureSummary,
  SessionKeptHarnessIds,
  type Redact,
  type Run,
  type WorkUnitLeaseInput
} from '@kitman/core'
import { poolClasses, type ResourcePool } from '@kitman/core/resource-class'
import { mergeTurnResource } from '@kitman/core/resource-claim'
import {
  claimRankOf,
  DefaultHoursPerPriorityLevel,
  nextClaimTurn,
  NoPriority,
  OverdueDrainMultiple,
  StoredClaimRanks,
  ThroughputWindowHours,
  type ClaimTurn
} from '@kitman/core/run-queue'
import type { RunnerHostCause } from '@kitman/core/runner-host-cause'
import { currentDate, toDate } from '@kitman/core/time'
import {
  changeRequests,
  kits,
  kitVersions,
  questionMessages,
  questions,
  releaseDrainMerges,
  repoBindings,
  resourceClaims,
  runnerReplicas,
  stepAttempts,
  tasks,
  taskTeams,
  teamDeliverySettings,
  teams,
  runs,
  workflowStates,
  workUnits,
  type WorkUnitKind
} from '@kitman/db'
import { runContextNotPrivate, runReadByEveryReaderOf, runTeamNotPrivate } from '@kitman/db/team-reader'
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  not,
  or,
  sql,
  type SQL
} from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { unrecordedAfterClaim } from './unrecorded-claims'
import {
  attachedWork,
  existsPerRow,
  leaseHolderServes,
  takenBesideSlots,
  takesAnyWork,
  teamReadableBy,
  unpausedRun
} from '../runner-eligibility'
import { runsBesideSlots } from '../named-deploys'
import { KitmanDb, type KitmanDbValue } from '../db'
import { conductorLoop } from '../conductor-loop'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { servedProtocolVersions } from '../kit.store'
import { heldLeaseWhere, holdsLease, leaseExpiry, nextFencingToken } from '../lease'
import { lockRuns, recordRunDisplays } from '../run-display-record'
import type { Transaction } from '../program-journal'
import { ObjectStorage } from '../object-storage'
import { SecretStore } from '../secret.store'
import { ConfirmedFeedbackFiler } from '../confirmed-feedback-filer'
import { TasteMemoryProposer } from '../taste-memory-proposer'
import { DeployFileReader } from '../deploy-file-reader'
import { EmbeddingSourceRegistry, emptyEmbeddingSourceRegistry, QueryEmbeddingWaiters } from '../embedding-work-units'
import { SimilarService } from '../similar'
import { MissionGate, Notifications, TaskCommands, TaskProgress } from '@kitman/tasks/application'

/** A journal write's authority: the orchestration Work Unit and the lease it holds. */
export type ProgramLease = WorkUnitLeaseInput & { readonly workUnitId: string }

export const storeContext = Effect.gen(function* () {
  const db = yield* KitmanDb
  const taskCommands = yield* TaskCommands
  const missionGate = yield* MissionGate
  const notifications = yield* Notifications
  const progress = yield* TaskProgress

  const noticed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(Notifications, notifications), Effect.provideService(TaskProgress, progress))

  const secretStore = Option.getOrUndefined(yield* Effect.serviceOption(SecretStore))
  const objects = Option.getOrUndefined(yield* Effect.serviceOption(ObjectStorage))
  const feedbackFiler = Option.getOrUndefined(yield* Effect.serviceOption(ConfirmedFeedbackFiler))
  const tasteMemoryProposer = Option.getOrUndefined(yield* Effect.serviceOption(TasteMemoryProposer))
  const deployFiles = Option.getOrUndefined(yield* Effect.serviceOption(DeployFileReader))

  const embeddingSourceRegistry = Option.getOrElse(
    yield* Effect.serviceOption(EmbeddingSourceRegistry),
    () => emptyEmbeddingSourceRegistry
  )

  const queryEmbeddingWaiters = Option.getOrUndefined(yield* Effect.serviceOption(QueryEmbeddingWaiters))
  const similarService = Option.getOrUndefined(yield* Effect.serviceOption(SimilarService))

  /** Strips the Run's Secret values from what is about to be stored. */
  const redactorFor = (runId: string) =>
    secretStore === undefined ? Effect.succeed<Redact>(json => json) : secretStore.redactor(runId)

  /** As `redactorFor`, reading the Run and its Secrets through `tx` (including uncommitted Run rows). */
  const redactorForIn = (tx: Transaction, runId: string) =>
    secretStore === undefined ? Effect.succeed<Redact>(json => json) : secretStore.redactorIn(tx, runId)

  /** As `redactorFor`, for text cut from the end of a longer one. */
  const cutRedactorFor = (runId: string) =>
    secretStore === undefined ? Effect.succeed((text: string) => text) : secretStore.cutRedactor(runId)

  /** A reported failure summary as it may be stored; one Kitman cannot check for the Run's Secrets is withheld. */
  const storedFailureSummary = (runId: string, reported: string) =>
    redactorFor(runId).pipe(
      Effect.match({
        onFailure: () => uncheckedFailureSummary,
        onSuccess: redact => safeFailureSummary(redact(reported))
      })
    )

  return {
    db,
    taskCommands,
    missionGate,
    noticed,
    redactorFor,
    redactorForIn,
    cutRedactorFor,
    storedFailureSummary,
    objects,
    feedbackFiler,
    tasteMemoryProposer,
    deployFiles,
    embeddingSourceRegistry,
    queryEmbeddingWaiters,
    similarService
  }
})

export const uncheckedFailureSummary =
  "Kitman withheld this failure summary because it could not check it for the Run's Secrets"

export type StoreContext = Effect.Success<typeof storeContext>

export const staleLease = () => new ApplicationError('stale_lease', 'Orchestration lease does not match')

export const claimOf = (lease: ProgramLease) => ({
  runnerId: lease.leaseOwnerId,
  runnerReplicaId: lease.runnerReplicaId,
  leaseId: lease.leaseId,
  fencingToken: lease.fencingToken,
  capacitySlot: lease.capacitySlot
})

/** Locks the Work Unit, and reads whether the Runner holding its lease still serves it. */
export const lockWorkUnit = (tx: Transaction, lease: ProgramLease, kind: WorkUnitKind = 'orchestration') =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({ unit: workUnits, holderServes: sql<boolean>`${leaseHolderServes(workUnits)}` })
      .from(workUnits)
      .where(and(eq(workUnits.id, lease.workUnitId), eq(workUnits.kind, kind)))
      .for('update', { of: workUnits })
      .limit(1)

    if (row === undefined) return yield* new ApplicationNotFoundError('Work Unit not found')

    return { ...row.unit, holderServes: row.holderServes }
  })

/** A Run Work Unit (never `'embedding'`), whose `runId` is always present. */
export type RunWorkUnit = typeof workUnits.$inferSelect & {
  readonly runId: string
  readonly kind: Exclude<WorkUnitKind, 'embedding'>
  readonly holderServes: boolean
}

/** Fails unless the locked Work Unit is active and `lease` still holds it, for a Runner that still serves it. */
export const requireHeld = (
  unit: typeof workUnits.$inferSelect & { readonly holderServes: boolean },
  lease: ProgramLease
): Effect.Effect<RunWorkUnit, ApplicationError> =>
  Effect.gen(function* () {
    const now = yield* currentDate

    if (
      unit.status !== 'active' ||
      unit.kind === 'embedding' ||
      unit.runId === null ||
      !unit.holderServes ||
      !holdsLease(unit, claimOf(lease)) ||
      unit.leaseExpiresAt === null ||
      unit.leaseExpiresAt.getTime() <= now.getTime()
    )
      return yield* staleLease()

    return { ...unit, runId: unit.runId, kind: unit.kind }
  })

export const requireLease = (tx: Transaction, lease: ProgramLease, kind: WorkUnitKind = 'orchestration') =>
  Effect.flatMap(lockWorkUnit(tx, lease, kind), unit => requireHeld(unit, lease))

/** The lease columns of a Work Unit no Runner holds; its fencing token stays, so the next lease fences this one out. */
export const noLease = {
  leaseOwnerId: null,
  leaseRunnerReplicaId: null,
  leaseId: null,
  capacitySlot: null,
  leaseExpiresAt: null,
  lastHeartbeatAt: null,
  claimIdempotencyKey: null
} as const

/** A Work Unit that takes a slot of `pool`; of either pool when it is left out. */
export const inPool = (pool: ResourcePool | undefined) =>
  pool === undefined ? undefined : inArray(workUnits.resourceClass, [...poolClasses(pool)])

const turnColumn = (pool: ResourcePool) => (pool === 'io' ? runnerReplicas.claimTurn : runnerReplicas.computeClaimTurn)

const poolLimit = (pool: ResourcePool, capacity: (typeof runnerReplicas.$inferSelect)['capacityJson'] | null) =>
  pool === 'io' ? capacity?.ioConcurrency : capacity?.computeConcurrency

/**
 * How many slots of `pool` a RunnerReplica reported and that pool's claim turn, read under a lock on its row so claims
 * racing on its slots count one at a time.
 */
const lockedReplica = (tx: Transaction, runnerReplicaId: string, pool: ResourcePool) =>
  Effect.map(
    tx
      .select({ capacity: runnerReplicas.capacityJson, turn: turnColumn(pool) })
      .from(runnerReplicas)
      .where(eq(runnerReplicas.id, runnerReplicaId))
      .for('no key update')
      .limit(1),
    ([replica]) =>
      replica === undefined ? undefined : { limit: poolLimit(pool, replica.capacity), turn: replica.turn }
  )

/** What the next claim of the RunnerReplica's `pool` takes first, read without the lock `heldOrOffered` reads it under. */
export const replicaClaimTurn = (q: Pick<Transaction, 'select'>, runnerReplicaId: string, pool: ResourcePool) =>
  Effect.map(
    q
      .select({ turn: turnColumn(pool) })
      .from(runnerReplicas)
      .where(eq(runnerReplicas.id, runnerReplicaId))
      .limit(1),
    ([replica]): ClaimTurn => replica?.turn ?? 'overdue'
  )

type PoolSlots = { readonly runnerReplicaId: string; readonly pool: ResourcePool }

/**
 * Whether the replica's live leases leave a slot of `pool` free. A slot runs one Work Unit at a time, so they fill as
 * many slots as they name; `asking`, a slot asking for work, has stopped running what it leased before, so it fills
 * none. `exclusive` work fills every compute slot.
 */
const poolHasRoom = (
  q: Pick<Transaction, 'select'>,
  { runnerReplicaId, pool }: PoolSlots,
  limit: number | undefined,
  now: Date,
  asking?: string
) =>
  Effect.map(
    q
      .select({
        filled: sql<number>`count(DISTINCT coalesce(${workUnits.capacitySlot}, ${workUnits.id}))::int`,
        exclusive: sql<boolean>`coalesce(bool_or(${workUnits.resourceClass} = 'exclusive'), false)`
      })
      .from(workUnits)
      .where(
        // The status is a literal so a cached plan still reads the partial lease index, not every row.
        and(
          sql`${workUnits.status} = 'active'`,
          sql`${workUnits.kind} <> 'embedding'`,
          isNotNull(workUnits.leaseId),
          eq(workUnits.leaseRunnerReplicaId, runnerReplicaId),
          gt(workUnits.leaseExpiresAt, now),
          inPool(pool),
          not(runsBesideSlots(workUnits.id, workUnits.leaseRunnerReplicaId)),
          asking === undefined ? undefined : sql`${workUnits.capacitySlot} IS DISTINCT FROM ${asking}`
        )
      ),
    ([held]) => held === undefined || (!held.exclusive && (limit === undefined || held.filled < limit))
  )

/**
 * Whether the RunnerReplica can take another lease in `pool`, counted from the slots its leases fill now. The lock on
 * its row makes claims racing on its slots count one at a time, so call this before choosing a Work Unit to lease.
 */
export const replicaHasRoom = (tx: Transaction, slots: PoolSlots, now: Date) =>
  Effect.gen(function* () {
    const replica = yield* lockedReplica(tx, slots.runnerReplicaId, slots.pool)

    return replica !== undefined && (yield* poolHasRoom(tx, slots, replica.limit, now))
  })

/** As `replicaHasRoom`, read without the lock, for saying why a claim found nothing. */
export const replicaLooksFull = (q: Pick<Transaction, 'select'>, slots: PoolSlots, now: Date) =>
  Effect.gen(function* () {
    const [replica] = yield* q
      .select({ capacity: runnerReplicas.capacityJson })
      .from(runnerReplicas)
      .where(eq(runnerReplicas.id, slots.runnerReplicaId))
      .limit(1)

    return !(yield* poolHasRoom(q, slots, poolLimit(slots.pool, replica?.capacity ?? null), now))
  })

/** Another of the replica's slots passed its turn on after this claim's order was read, so the order is to be read again. */
export class ClaimTurnPassed extends Data.TaggedError('ClaimTurnPassed')<{ readonly message: string }> {
  constructor() {
    super({ message: "Another slot's claim passed the RunnerReplica's turn on" })
  }
}

/** What a claim that asks for work beside the slots asks for, so full slots do not hold it back. */
export interface BesideSlotsClaim {
  readonly resolveOnly?: boolean | undefined
  readonly deployOnly?: boolean | undefined
  readonly unnamedDeployOnly?: boolean | undefined
}

export const asksBesideSlots = (claim: BesideSlotsClaim) =>
  claim.resolveOnly === true || claim.deployOnly === true || claim.unnamedDeployOnly === true

type SlotClaim = PoolSlots &
  BesideSlotsClaim & {
    readonly runnerId: string
    readonly capacitySlot: string
    readonly idempotencyKey: string
    readonly heldOnly?: boolean
    readonly turn?: ClaimTurn | undefined
  }

/** The pool's turn when the claim's slot has room for it, under the lock on the replica's row; undefined when it has none. */
const turnWithRoom = (tx: Transaction, claim: SlotClaim, now: Date) =>
  Effect.gen(function* () {
    const replica = yield* lockedReplica(tx, claim.runnerReplicaId, claim.pool)

    if (replica === undefined) return undefined

    if (asksBesideSlots(claim)) return replica.turn

    return (yield* poolHasRoom(tx, claim, replica.limit, now, claim.capacitySlot)) ? replica.turn : undefined
  })

/**
 * The Work Unit the claim already holds, else one offered to it. Requests of one claim may overlap, so what it holds is
 * read again under the replica's lock: only the first of them leases new work. One that finds the claim holding work of
 * another kind gets neither. One whose order was read on another `turn` than the replica is on under the lock fails with
 * `ClaimTurnPassed`, as the kind it asks for may no longer go first.
 */
export const heldOrOffered = <Row, HeldError, HeldServices, OfferedError, OfferedServices>(
  tx: Transaction,
  claim: SlotClaim,
  now: Date,
  read: {
    readonly held: Effect.Effect<Row | undefined, HeldError, HeldServices>
    readonly offered: (turn: ClaimTurn) => Effect.Effect<Row | undefined, OfferedError, OfferedServices>
  }
) =>
  Effect.gen(function* () {
    const held = yield* read.held

    if (held !== undefined || claim.heldOnly === true) return { held, offered: undefined }

    const turn = yield* turnWithRoom(tx, claim, now)
    const heldMeanwhile = yield* read.held

    if (heldMeanwhile !== undefined || turn === undefined) return { held: heldMeanwhile, offered: undefined }

    const [otherKind] = yield* tx.select({ id: workUnits.id }).from(workUnits).where(heldByClaim(claim, now)).limit(1)

    if (otherKind !== undefined) return { held: undefined, offered: undefined }

    if (claim.turn !== undefined && claim.turn !== turn) return yield* new ClaimTurnPassed()

    return { held: undefined, offered: yield* read.offered(turn) }
  })

type LeasingClaim = PoolSlots &
  BesideSlotsClaim & {
    readonly runnerId: string
    readonly capacitySlot: string
    readonly idempotencyKey: string
    readonly leaseDurationSeconds?: number
    readonly finishedJudgement?: boolean
    readonly experimentSideAttempt?: boolean
  }

/**
 * Passes the turn of the claim's pool on by the Work Unit it is about to lease, whose `claim_rank` the lease changes. Work
 * claimed outside the claim order, beside the slots, a completed Run's Judgement, or an Experiment side attempt, takes no turn.
 */
const passClaimTurn = (
  tx: Transaction,
  unit: Pick<typeof workUnits.$inferSelect, 'id' | 'workspaceId'>,
  claim: LeasingClaim,
  now: Date
) =>
  Effect.gen(function* () {
    if (asksBesideSlots(claim) || claim.finishedJudgement === true || claim.experimentSideAttempt === true) return

    const [claimed] = yield* tx
      .select({
        claimRank: workUnits.claimRank,
        ships: claimShips,
        overdueSince: claimOverdueSince(now, { workspaceId: unit.workspaceId })
      })
      .from(workUnits)
      .where(eq(workUnits.id, unit.id))

    if (claimed === undefined) return
    const turn = yield* replicaClaimTurn(tx, claim.runnerReplicaId, claim.pool)

    const next = nextClaimTurn(turn, {
      rank: claimRankOf(claimed.claimRank, claimed.ships),
      overdueSince: claimed.overdueSince
    })

    if (next !== turn)
      yield* tx
        .update(runnerReplicas)
        .set(claim.pool === 'io' ? { claimTurn: next } : { computeClaimTurn: next })
        .where(eq(runnerReplicas.id, claim.runnerReplicaId))
  })

export const leaseWorkUnit = (tx: Transaction, unit: typeof workUnits.$inferSelect, claim: LeasingClaim, now: Date) =>
  Effect.gen(function* () {
    yield* passClaimTurn(tx, unit, claim, now)

    const [leased] = yield* tx
      .update(workUnits)
      .set({
        leaseOwnerId: claim.runnerId,
        leaseRunnerReplicaId: claim.runnerReplicaId,
        leaseId: createId(),
        fencingToken: yield* nextFencingToken(unit),
        capacitySlot: claim.capacitySlot,
        leaseExpiresAt: leaseExpiry(now, claim.leaseDurationSeconds),
        lastHeartbeatAt: now,
        claimIdempotencyKey: claim.idempotencyKey,
        leaseAttempt: unit.leaseAttempt + 1,
        unrecordedLeases: unit.kind === 'orchestration' ? unit.unrecordedLeases + 1 : 0,
        ...(unit.kind === 'orchestration' && unit.runId !== null
          ? yield* unrecordedAfterClaim(tx, { ...unit, runId: unit.runId }, now)
          : undefined),
        claimRank: 0,
        updatedAt: now
      })
      .where(eq(workUnits.id, unit.id))
      .returning()

    return leased
  })

export const heartbeatLease = (
  db: KitmanDbValue,
  lease: ProgramLease,
  kind: WorkUnitKind,
  leaseDurationSeconds?: number
) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    // A held lease renews in one write; anything else takes the locked read, which says why.
    const renewed = yield* db
      .update(workUnits)
      .set({ leaseExpiresAt: leaseExpiry(now, leaseDurationSeconds), lastHeartbeatAt: now, updatedAt: now })
      .where(
        and(
          eq(workUnits.id, lease.workUnitId),
          eq(workUnits.kind, kind),
          sql`${workUnits.status} = 'active'`,
          heldLeaseWhere(workUnits, claimOf(lease), now),
          leaseHolderServes(workUnits)
        )
      )
      .returning({ id: workUnits.id })

    if (renewed.length > 0) return { settled: false }

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        const unit = yield* lockWorkUnit(tx, lease, kind)

        if (unit.status !== 'active') return { settled: true }
        yield* requireHeld(unit, lease)
        const now = yield* currentDate
        yield* tx
          .update(workUnits)
          .set({ leaseExpiresAt: leaseExpiry(now, leaseDurationSeconds), lastHeartbeatAt: now, updatedAt: now })
          .where(eq(workUnits.id, lease.workUnitId))

        return { settled: false }
      })
    )
  })

/** Crashes in a row after which a program's Run fails rather than being offered again. */
export const maxProgramCrashes = 5

/** Leases in a row that ran out with nothing recorded after which a program's Run fails rather than being offered again. */
export const maxUnrecordedLeases = 5

/** Whether the Work Unit's lease, once it runs out, is the last its program is given. */
export const onLastLease = gte(workUnits.unrecordedLeases, maxUnrecordedLeases)

/** Starts the count of leases with nothing recorded again, as the program recorded something under this one. */
export const madeProgress = (tx: Transaction, unit: Pick<typeof workUnits.$inferSelect, 'id' | 'unrecordedLeases'>) =>
  unit.unrecordedLeases === 0
    ? Effect.void
    : Effect.asVoid(tx.update(workUnits).set({ unrecordedLeases: 0 }).where(eq(workUnits.id, unit.id)))

/** Why Kitman refuses the Run's program whatever it does: its Kit was built for a Runner protocol no longer served. */
const programRefusal = (tx: Transaction, runId: string) =>
  Effect.gen(function* () {
    const [pinned] = yield* tx
      .select({
        name: kits.name,
        npmVersion: kitVersions.npmVersion,
        number: kitVersions.number,
        protocolVersion: kitVersions.protocolVersion
      })
      .from(runs)
      .innerJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
      .leftJoin(kits, eq(kits.id, kitVersions.kitId))
      .where(eq(runs.id, runId))
      .limit(1)

    if (pinned === undefined || servedProtocolVersions.includes(pinned.protocolVersion)) return undefined
    const kit = pinned.name === null ? 'Its Kit' : `${pinned.name}@${pinned.npmVersion ?? `version ${pinned.number}`}`

    return `Kitman refused its program: ${kit} was built for Runner protocol ${pinned.protocolVersion}, which this Kitman no longer serves. Run it again on a version of the Kit built for protocol ${servedProtocolVersions.join(', ')}.`
  })

/** Before the lease's own Work Unit is locked, as lock order has it. */
const lockLeasedRun = (tx: Transaction, lease: ProgramLease) =>
  Effect.gen(function* () {
    const [leased] = yield* tx
      .select({ runId: workUnits.runId })
      .from(workUnits)
      .where(eq(workUnits.id, lease.workUnitId))
      .limit(1)

    if (leased !== undefined && leased.runId !== null) yield* lockRuns(tx, [leased.runId])
  })

/**
 * Gives a lease back and counts the crashes in a row. The crash that reaches `maxProgramCrashes`, or one of a program
 * Kitman refuses, keeps the lease, so its holder can finish the Run under it: `exhausted`, and `refused` says why.
 */
export const releaseLeaseIn = (tx: Transaction, lease: ProgramLease, kind: WorkUnitKind, crashed = false) =>
  Effect.gen(function* () {
    if (kind === 'orchestration') yield* lockLeasedRun(tx, lease)
    const unit = yield* requireLease(tx, lease, kind)
    const now = yield* currentDate
    const consecutiveCrashes = crashed ? unit.consecutiveCrashes + 1 : 0
    const refused = crashed && kind === 'orchestration' ? yield* programRefusal(tx, unit.runId) : undefined
    const exhausted = refused !== undefined || consecutiveCrashes >= maxProgramCrashes
    yield* tx
      .update(workUnits)
      .set({ ...(exhausted ? undefined : noLease), consecutiveCrashes, unrecordedLeases: 0, updatedAt: now })
      .where(eq(workUnits.id, lease.workUnitId))

    if (kind === 'orchestration') yield* recordRunDisplays(tx, [unit.runId], now)

    return { exhausted, refused, runId: unit.runId }
  })

export const releaseLease = (db: KitmanDbValue, lease: ProgramLease, kind: WorkUnitKind, crashed = false) =>
  db.transaction(tx => releaseLeaseIn(tx, lease, kind, crashed))

/** Records, on a Work Unit its Runner failed for a cause on its own host, that cause and the Runner. */
export const recordHostCauseIn = (
  tx: Transaction,
  failure: { readonly workUnitId: string; readonly runnerId: string; readonly hostCause: RunnerHostCause }
) =>
  tx
    .update(workUnits)
    .set({ hostCause: failure.hostCause, hostRunnerId: failure.runnerId })
    .where(eq(workUnits.id, failure.workUnitId))

/** Clears the lease of a Work Unit that never started under it, leaving its crashes in a row as they were. */
export const releaseUnstartedLease = (tx: Transaction, lease: ProgramLease, kind: WorkUnitKind) =>
  Effect.gen(function* () {
    if (kind === 'orchestration') yield* lockLeasedRun(tx, lease)
    const unit = yield* requireLease(tx, lease, kind)
    const now = yield* currentDate

    yield* tx
      .update(workUnits)
      .set({ ...noLease, unrecordedLeases: 0, updatedAt: now })
      .where(eq(workUnits.id, lease.workUnitId))

    if (kind === 'orchestration') yield* recordRunDisplays(tx, [unit.runId], now)

    return unit
  })

/** Locks a Child Run's parent, before any of the Child's rows: stopping the parent takes them in that order. */
export const lockParent = (tx: Transaction, parentRunId: string | null) =>
  parentRunId === null
    ? Effect.void
    : tx.select({ id: runs.id }).from(runs).where(eq(runs.id, parentRunId)).for('no key update')

/**
 * Locks the lease's Run and then its Work Unit, the order offerResume and stopping a Run take them in. Settling the
 * lease can settle a Child's parent, so `settling` locks the parent first.
 */
export const requireRunLease = (tx: Transaction, lease: ProgramLease, settling = false) =>
  Effect.gen(function* () {
    const [owned] = yield* tx
      .select({ runId: runs.id, parentRunId: runs.parentRunId })
      .from(workUnits)
      .innerJoin(runs, eq(runs.id, workUnits.runId))
      .where(and(eq(workUnits.id, lease.workUnitId), eq(workUnits.kind, 'orchestration')))
      .limit(1)

    if (settling) yield* lockParent(tx, owned?.parentRunId ?? null)

    const [run] =
      owned === undefined
        ? []
        : yield* tx.select().from(runs).where(eq(runs.id, owned.runId)).for('no key update').limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError('Work Unit not found')

    return { run, unit: yield* requireLease(tx, lease) }
  })

export const requireCapability = (run: Pick<typeof runs.$inferSelect, 'grantedCapabilities'>, capability: string) =>
  (run.grantedCapabilities ?? []).includes(capability)
    ? Effect.void
    : Effect.fail(
        new ApplicationError(
          'capability_denied',
          `This Run was not granted the "${capability}" capability its Loop needs for this Step`
        )
      )

/** Locks the program's Run and its lease, and checks the Run was granted `capability`. */
export const requireGranted = (tx: Transaction, lease: ProgramLease, capability: string) =>
  Effect.gen(function* () {
    const { run } = yield* requireRunLease(tx, lease)

    yield* requireCapability(run, capability)

    return run
  })

/** Work in the Runner's Teams; a Run without a Team goes to Workspace-wide Runners or its requester's personal Runner. */
export type TeamReach = {
  readonly workspaceId: string
  readonly teamIds: readonly string[]
  readonly everyTeam?: boolean | undefined
  readonly wholeWorkspace?: boolean | undefined
  /** The Workspaces its owner attached the personal Runner to, where it also serves their `attachedWork`. */
  readonly attachedWorkspaceIds?: readonly string[] | undefined
}

/**
 * Whether a claim would find a row, read without a transaction or lock. The held and offered reads are a UNION rather
 * than an OR, which would keep Postgres from planning each on its own index. Most claims find nothing, so they skip the
 * transaction; work committed after the read sends its own work signal, which wakes another claim.
 */
export const anyRow = <E, R>(rows: Effect.Effect<readonly unknown[], E, R>) =>
  Effect.map(rows, found => found.length > 0)

/** The Work Unit's `priority` in `QueuedWork`: its Run's Task priority, read at the claim so a change counts at once. */
export const claimPriority = sql<number>`coalesce((
  SELECT CASE ${tasks.priority} WHEN 0 THEN 5 ELSE ${tasks.priority} END
  FROM ${runs} JOIN ${tasks} ON ${tasks.id} = ${runs.taskId}
  WHERE ${runs.id} = ${workUnits.runId}
), 5)`.mapWith(Number)

const hoursPerPriorityLevelOf = (teamId: AnyPgColumn | SQL) =>
  sql<number>`coalesce((
  SELECT ${teamDeliverySettings.hoursPerPriorityLevel} FROM ${teamDeliverySettings}
  WHERE ${teamDeliverySettings.teamId} = ${teamId}
), ${sql.raw(String(DefaultHoursPerPriorityLevel))})`.mapWith(Number)

/** The Work Unit's `hoursPerPriorityLevel` in `QueuedWork`: its Team's, or the default. */
export const claimHoursPerPriorityLevel = hoursPerPriorityLevelOf(workUnits.teamId)

/** `agedUrgency` in SQL: the priority, one level more urgent for each period the Work Unit has waited by `now`. */
export const claimUrgency = (now: Date) =>
  sql<number>`greatest(1, ${claimPriority} - floor(
    greatest(0, extract(epoch FROM (${now.toISOString()}::timestamp - ${workUnits.createdAt})))
      / (3600 * ${claimHoursPerPriorityLevel})
  ))::int`.mapWith(Number)

/**
 * Whether the Work Unit aliased `unit`, of the Run aliased `run`, is queued for a slot at `now`: live, unleased, of
 * an unpaused running Run, and, as an agent Step, waiting and not parked on an open Question.
 */
export const queuedForSlot = (unit: string, run: string, now: Date) => {
  const [queued, queuedRun, attempt, question, reply] = [
    unit,
    run,
    `${unit}_attempt`,
    `${unit}_question`,
    `${unit}_reply`
  ].map(sql.raw)

  const keptHarnesses = sql.join(
    SessionKeptHarnessIds.map(harness => sql`${harness}`),
    sql`, `
  )

  return sql<boolean>`(
    ${queued}.status = 'active'
    AND ${queuedRun}.status = 'running'
    AND ${unpausedRun(sql`${queued}.run_id`)}
    AND (${queued}.lease_expires_at IS NULL OR ${queued}.lease_expires_at <= ${now.toISOString()}::timestamp)
    AND (
      ${queued}.kind <> 'agent_step'
      OR ${existsPerRow(sql`
        SELECT 1 FROM ${stepAttempts} AS ${attempt}
        WHERE ${attempt}.id = ${queued}.id
          AND ${attempt}.status = 'waiting'
          AND ${attempt}.deferred_name IS NOT NULL
          AND ${attempt}.waiting_for IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM ${questions} AS ${question}
            WHERE ${question}.run_id = ${attempt}.run_id
              AND ${question}.status = 'open'
              AND ${question}.step_key = ${attempt}.step_key
              AND ${question}.step_attempt_id IS NOT NULL
              AND ${question}.refused_push IS DISTINCT FROM 'working'
              AND NOT (
                ${question}.refused_push IS NULL
                AND ${attempt}.started_at IS NOT NULL
                AND ${attempt}.launch_json->>'harness' IN (${keptHarnesses})
                AND EXISTS (
                  SELECT 1 FROM ${questionMessages} AS ${reply}
                  WHERE ${reply}.question_id = ${question}.id
                    AND ${reply}.user_id IS NOT NULL
                    AND ${reply}.sequence > ${question}.reply_handled_sequence
                )
              )
          )
      `)}
    )
  )`
}

/** Whether the Work Unit aliased `unit` settled in the window before `now` that throughput is read over. */
const servedLately = (unit: string, now: Date) => {
  const served = sql.raw(unit)

  return sql<boolean>`(
    ${served}.status IN ('completed', 'failed')
    AND ${served}.settled_at > ${now.toISOString()}::timestamp - make_interval(hours => ${sql.raw(String(ThroughputWindowHours))})
    AND ${served}.settled_at <= ${now.toISOString()}::timestamp
  )`
}

/**
 * `QueueThroughput.queued` in SQL: the Work Unit's Workspace's live Work Units queued for a slot at `now` no later
 * than it (excluding paused Runs, completed Runs' Judgements, agent Steps parked on an open Question, and other
 * `resolveRevisions` or `releaseBuild` Steps, which need no slot) that every reader of the Work Unit may read. This, `claimServed` and
 * `claimLatestOverdue` read the queue again for each row, so a claim orders by `passedBounds` instead.
 */
export const claimQueued = (now: Date) =>
  sql<number>`(
  SELECT count(*) FROM ${workUnits} AS queued
  JOIN ${runs} AS queued_run ON queued_run.id = queued.run_id
  WHERE queued.workspace_id = ${workUnits.workspaceId}
    AND ${queuedForSlot('queued', 'queued_run', now)}
    AND queued.created_at <= ${workUnits.createdAt}
    AND (queued.id = ${workUnits.id} OR NOT ${takenBesideSlots(sql`queued.id`)})
    AND ${runReadByEveryReaderOf('queued_run', { runId: workUnits.runId, teamId: workUnits.teamId })}
)`.mapWith(Number)

/**
 * `QueueThroughput.served` in SQL: the Work Unit's Workspace's Work Units that held a slot and settled in the window
 * before `now`, that every reader of the Work Unit may read.
 */
export const claimServed = (now: Date) =>
  sql<number>`(
  SELECT count(*) FROM ${workUnits} AS served
  JOIN ${runs} AS served_run ON served_run.id = served.run_id
  WHERE served.workspace_id = ${workUnits.workspaceId}
    AND ${servedLately('served', now)}
    AND NOT ${takenBesideSlots(sql`served.id`)}
    AND ${runReadByEveryReaderOf('served_run', { runId: workUnits.runId, teamId: workUnits.teamId })}
)`.mapWith(Number)

/**
 * `QueueThroughput.latestOverdue` in SQL: the latest `overdue_since` recorded among the Work Unit's Workspace's work
 * queued for a slot at `now` that every reader of the Work Unit may read.
 */
export const claimLatestOverdue = (now: Date) =>
  sql<Date | null>`(
  SELECT max(recorded.overdue_since) FROM ${workUnits} AS recorded
  JOIN ${runs} AS recorded_run ON recorded_run.id = recorded.run_id
  WHERE recorded.workspace_id = ${workUnits.workspaceId}
    AND recorded.overdue_since IS NOT NULL
    AND NOT ${takenBesideSlots(sql`recorded.id`)}
    AND ${queuedForSlot('recorded', 'recorded_run', now)}
    AND ${runReadByEveryReaderOf('recorded_run', { runId: workUnits.runId, teamId: workUnits.teamId })}
)`.mapWith(workUnits.createdAt)

/** The Workspaces whose queues a claim reads: its Runner's own, and those its owner attached it to. */
export interface ClaimScope {
  readonly workspaceId: string
  readonly attachedWorkspaceIds?: readonly string[] | undefined
}

/** By id, not by a subquery: Postgres then knows how little of a queue they hold and seeks it by index. */
export const inScope = (workspaceId: SQL, scope: ClaimScope | undefined) => {
  if (scope === undefined)
    return sql`${workspaceId} = ANY(ARRAY(SELECT DISTINCT active.workspace_id FROM ${workUnits} AS active WHERE active.status = 'active'))`

  return inArray(workspaceId, [scope.workspaceId, ...(scope.attachedWorkspaceIds ?? [])])
}

/**
 * `passedBoundAt` of every active Work Unit of `scope`, or of every Workspace without one, that is past its bound at
 * `now` with none recorded, as rows of its `id`, `at`, and whether it is `queued` for a slot.
 *
 * It reads the queue once for all of them. Each counted Work Unit has one `audience`, the widest whose every reader may
 * read its Run: the Workspace, the Run's private Team, or the Run alone. A Work Unit's `QueueThroughput` is what those
 * three hold of its own, as `runReadByEveryReaderOf` has it: running counts over `created_at` for `queued`, and
 * `tally` for `served` and `latestOverdue`.
 */
export const passedBounds = (now: Date, scope?: ClaimScope) => {
  const queuedBefore = (audience: 'workspace' | 'team' | 'run') => {
    const readers = sql.raw(`unit.${audience}`)

    return sql`count(*) FILTER (WHERE unit.queued AND NOT unit.beside_slots AND unit.audience = ${readers})
      OVER (PARTITION BY ${readers} ORDER BY unit.created_at)`
  }

  return sql`(
  WITH unit AS MATERIALIZED (
    SELECT counted.*, CASE
      WHEN NOT counted.context_shared THEN counted.run
      WHEN counted.team_shared THEN counted.workspace
      ELSE counted.team
    END AS audience
    FROM (
      SELECT work.id, work.team_id, work.created_at, work.overdue_since, work.status = 'active' AS active,
        'workspace:' || work.workspace_id AS workspace, 'team:' || work.team_id AS team, 'run:' || work.run_id AS run,
        ${runTeamNotPrivate('work_run')} AS team_shared, ${runContextNotPrivate('work_run')} AS context_shared,
        ${queuedForSlot('work', 'work_run', now)} AS queued, ${takenBesideSlots(sql`work.id`)} AS beside_slots
      FROM ${workUnits} AS work
      -- Looked up per row, as existsPerRow does: joined plainly, a claim can read the Runs of every Workspace.
      CROSS JOIN LATERAL (SELECT * FROM ${runs} AS own_run WHERE own_run.id = work.run_id OFFSET 0) AS work_run
      WHERE ${inScope(sql`work.workspace_id`, scope)} AND work.kind <> 'embedding' AND (work.status = 'active' OR ${servedLately('work', now)})
    ) AS counted
  ), tally AS (
    SELECT unit.audience, count(*) FILTER (WHERE NOT unit.active) AS served,
      max(unit.overdue_since) FILTER (WHERE unit.queued) AS latest_overdue
    FROM unit WHERE NOT unit.beside_slots GROUP BY unit.audience
  )
  SELECT bounded.id, bounded.queued, greatest(bounded.bound, bounded.latest_overdue) AS at
  FROM (
    SELECT unit.id, unit.queued, unit.overdue_since,
      greatest(of_workspace.latest_overdue, of_team.latest_overdue, of_run.latest_overdue) AS latest_overdue,
      unit.created_at + make_interval(secs => least(
        ${sql.raw(String(NoPriority))} * 3600.0 * ${hoursPerPriorityLevelOf(sql`unit.team_id`)},
        ${sql.raw(String(OverdueDrainMultiple))} * (
          ${queuedBefore('workspace')} + ${queuedBefore('team')} + ${queuedBefore('run')}
          + (unit.queued AND unit.beside_slots)::int
        ) * ${sql.raw(String(ThroughputWindowHours * 3600))}.0
          / nullif(coalesce(of_workspace.served, 0) + coalesce(of_team.served, 0) + coalesce(of_run.served, 0), 0)
      )) AS bound
    FROM unit
    LEFT JOIN tally AS of_workspace ON of_workspace.audience = unit.workspace
    LEFT JOIN tally AS of_team ON of_team.audience = unit.team
    LEFT JOIN tally AS of_run ON of_run.audience = unit.run
    WHERE unit.active
  ) AS bounded
  WHERE bounded.overdue_since IS NULL AND bounded.bound <= ${now.toISOString()}::timestamp
)`
}

/**
 * `passedBoundAt` in SQL: when the Work Unit went past its bound, as recorded or by `overdueAfterMillis`, or null. The
 * `passedBounds` of `scope`, which holds the Work Unit's Workspace, names no row of the query, so Postgres reads them
 * once for all its rows, and only when it has one to order.
 */
export const claimOverdueSince = (now: Date, scope: ClaimScope) =>
  sql<Date | null>`coalesce(${workUnits.overdueSince}, ((
  SELECT jsonb_object_agg(passed.id, passed.at) FROM ${passedBounds(now, scope)} AS passed
) ->> ${workUnits.id})::timestamp)`.mapWith(workUnits.createdAt)

/** `ClaimOrdered.overdueRecorded` in SQL. */
export const claimOverdueRecorded = sql<boolean>`(${workUnits.overdueSince} IS NOT NULL)`.mapWith(Boolean)

export const unsettledStatuses: readonly Run['status'][] = ['pending', 'running', 'blocked']

/**
 * Whether the Run of `lineage` holds a `drain` Release back though it lands nothing more: a Conductor whose
 * ChangeRequest merged into its repository's default branch while merges wait there.
 */
const mergedConductorHoldsDrain = sql`(
  lineage.loop_id = ${conductorLoop} AND ${inArray(sql`lineage.status`, [...unsettledStatuses])} AND EXISTS (
    SELECT 1 FROM ${changeRequests} landed
    JOIN ${repoBindings} repository
      ON repository.id = landed.repo_binding_id AND repository.default_target_branch = landed.target_branch
    JOIN ${releaseDrainMerges} waiting ON waiting.repo_binding_id = repository.id
    WHERE landed.id = lineage.change_request_id AND landed.workspace_id = lineage.workspace_id
      AND landed.status = 'merged'
  )
)`

/**
 * Whether the Run of `lineage` is a Conductor whose ChangeRequest is in its forge's merge queue, where it let the
 * merge turn go.
 */
const queuedConductorShips = sql`(
  lineage.loop_id = ${conductorLoop} AND ${inArray(sql`lineage.status`, [...unsettledStatuses])} AND EXISTS (
    SELECT 1 FROM ${changeRequests} landing
    WHERE landing.id = lineage.change_request_id AND landing.workspace_id = lineage.workspace_id
      AND landing.status = 'open' AND landing.merge_queued_at IS NOT NULL
  )
)`

/**
 * Whether the Work Unit's Run, or a Run above it, ships merged work: a Release, a Run holding a branch's merge turn,
 * a merged Conductor a `drain` Release waits for, or a Conductor whose ChangeRequest is in its forge's merge queue.
 * Read at the claim, as each changes while the Work Unit waits.
 */
export const claimShips = sql<boolean>`EXISTS (
  WITH RECURSIVE lineage AS (
    SELECT run.id, run.parent_run_id, run.role, run.workspace_id, run.loop_id, run.status,
      run.input_json->>'changeRequestId' AS change_request_id
    FROM ${runs} run WHERE run.id = ${workUnits.runId}
    UNION ALL
    SELECT parent.id, parent.parent_run_id, parent.role, parent.workspace_id, parent.loop_id, parent.status,
      parent.input_json->>'changeRequestId'
    FROM ${runs} parent JOIN lineage ON parent.id = lineage.parent_run_id
  )
  SELECT 1 FROM lineage
  WHERE lineage.role = 'release' OR EXISTS (
    SELECT 1 FROM ${resourceClaims} turn
    WHERE turn.run_id = lineage.id AND turn.resource LIKE ${`${mergeTurnResource(undefined, '')}%`}
  ) OR ${mergedConductorHoldsDrain} OR ${queuedConductorShips}
)`.mapWith(Boolean)

/**
 * `compareClaimOrder` in SQL at `now` for a replica on `turn`: ship what is merged, by stored rank, then work in
 * progress when it is its turn, then overdue work by when it became overdue, then finish what is started, then the
 * Task's priority, then the most aged urgency, then the oldest. `overdueSince` is `claimOverdueSince`, or the name a
 * query selects it as, which then reads it once.
 */
export const claimOrderBy = (now: Date, turn: ClaimTurn, overdueSince: SQL) =>
  [
    asc(sql`CASE WHEN ${claimShips} THEN ${workUnits.claimRank} ELSE ${sql.raw(String(StoredClaimRanks.length))} END`),
    ...(turn === 'in_progress' ? [asc(sql`least(${workUnits.claimRank}, 1)`)] : []),
    asc(overdueSince),
    desc(claimOverdueRecorded),
    asc(workUnits.claimRank),
    asc(claimPriority),
    asc(claimUrgency(now)),
    asc(workUnits.rootRunCreatedAt),
    asc(workUnits.createdAt),
    asc(workUnits.id)
  ] as const

export const reachesEveryTeam = (input: TeamReach) => input.everyTeam === true || input.wholeWorkspace === true

export const isAttached = (input: TeamReach) => (input.attachedWorkspaceIds ?? []).length > 0

/**
 * Work in a Team the Runner serves: for a Runner of every Team any of the Workspace's, checked in the claim
 * itself rather than by first reading every Team id of the Workspace.
 */
export const inTeams = (_tx: Pick<Transaction, 'select'>, teamId: AnyPgColumn, input: TeamReach) =>
  reachesEveryTeam(input)
    ? sql`${teamId} = ANY(ARRAY(SELECT ${teams.id} FROM ${teams} WHERE ${teams.organizationId} = ${input.workspaceId}))`
    : input.teamIds.length === 0
      ? sql`false`
      : inArray(teamId, [...input.teamIds])

/** Who asked for the Run, of a query that reads `runs`. */
export const runRequester = sql<string | null>`${runs.triggerJson}->'metadata'->>'requestedByUserId'`

export const requesterOf = (tx: Pick<Transaction, 'select'>, runId: string) =>
  Effect.map(
    tx.select({ requester: runRequester }).from(runs).where(eq(runs.id, runId)).limit(1),
    ([run]) => run?.requester ?? null
  )

export const requestedBy = (tx: Pick<Transaction, 'select'>, runId: AnyPgColumn, userId: string) =>
  exists(
    tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, runId), sql`${runRequester} = ${userId}`))
  )

export const reaches = (
  tx: Pick<Transaction, 'select'>,
  teamId: AnyPgColumn,
  runId: AnyPgColumn,
  input: TeamReach & { readonly personalOwnerUserId?: string | undefined }
) =>
  or(
    inTeams(tx, teamId, input),
    and(
      isNull(teamId),
      input.wholeWorkspace === true
        ? sql`true`
        : input.personalOwnerUserId === undefined
          ? sql`false`
          : requestedBy(tx, runId, input.personalOwnerUserId)
    )
  )

/**
 * A Work Unit the Runner reaches: in its own Workspace by `reaches`, or `inTeams` without `teamless`; with
 * `attachedWorkspaceIds`, also `attachedWork` of its owner, `teamless` or not. None for a Runner of a role, whose own
 * claims do not read this.
 */
export const reachedWorkUnit = (
  tx: Pick<Transaction, 'select'>,
  input: TeamReach & { readonly runnerId: string; readonly personalOwnerUserId?: string | undefined },
  teamless: boolean
) => {
  const own = and(
    eq(workUnits.workspaceId, input.workspaceId),
    input.personalOwnerUserId === undefined ? undefined : teamReadableBy(workUnits.teamId, input.personalOwnerUserId),
    teamless ? reaches(tx, workUnits.teamId, workUnits.runId, input) : inTeams(tx, workUnits.teamId, input)
  )

  return and(
    takesAnyWork(input.runnerId),
    !isAttached(input) || input.personalOwnerUserId === undefined
      ? own
      : and(
          inScope(sql`${workUnits.workspaceId}`, input),
          or(own, attachedWork(input.runnerId, input.personalOwnerUserId, workUnits))
        )
  )
}

const ranOut = (now: Date) => lte(workUnits.leaseExpiresAt, now)

/** A held lease to take back: it ran out, or its Runner no longer serves the Work Unit. */
export const lapsedLease = (now: Date) =>
  and(isNotNull(workUnits.leaseId), or(ranOut(now), not(leaseHolderServes(workUnits))))

/** How long a Step whose agent works on in an Environment is kept for its Runner, from when that was last heard from. */
const awaitedRunnerMillis = 10 * 60_000

/** Whether an agent Step whose lease ran out is kept for the Runner of that lease, in whose Environment its agent works on. */
export const awaitsItsRunner = (now: Date) => sql<boolean>`(
  ${workUnits.leaseId} IS NOT NULL
  AND ${stepAttempts.launchJson}->>'ranIn' IS NOT DISTINCT FROM 'vm'
  AND ${workUnits.lastHeartbeatAt} IS NOT NULL
  AND ${workUnits.lastHeartbeatAt} > ${toDate(now.getTime() - awaitedRunnerMillis).toISOString()}::timestamp
  AND ${leaseHolderServes(workUnits)}
)`

/** A held lease that ran out and was the last its program is given. */
export const lastLeaseRanOut = (now: Date) => and(isNotNull(workUnits.leaseId), ranOut(now), onLastLease)

/** The count of leases with nothing recorded once a lapsed one is taken back: one cut short starts it again. */
export const unrecordedLeasesTakenBack = (now: Date) =>
  sql<number>`CASE WHEN ${ranOut(now)} THEN ${workUnits.unrecordedLeases} ELSE 0 END`

/** A Work Unit's lease, held by `runnerId` under `idempotencyKey`, that its Runner still serves. */
export const heldByClaim = (input: { readonly runnerId: string; readonly idempotencyKey: string }, now: Date) =>
  and(
    sql`${workUnits.status} = 'active'`,
    eq(workUnits.leaseOwnerId, input.runnerId),
    eq(workUnits.claimIdempotencyKey, input.idempotencyKey),
    gt(workUnits.leaseExpiresAt, now),
    leaseHolderServes(workUnits)
  )

export const rootRunOf = (tx: KitmanDb['Service'] | Transaction, run: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    let current = run

    while (current.parentRunId !== null) {
      const [parent] = yield* tx.select().from(runs).where(eq(runs.id, current.parentRunId)).limit(1)

      if (parent === undefined) break
      current = parent
    }

    return current.id
  })

/** The Team's default state when it is a pickup state, else the first pickup state in the order given. */
export const preferredPickup = <State extends { readonly id: string; readonly pickup: boolean }>(
  states: readonly State[],
  defaultStateId: string | null | undefined
) => states.find(state => state.pickup && state.id === defaultStateId) ?? states.find(state => state.pickup)

/** Each Team's preferred pickup state, by Team; a Team without one is left out. */
export const pickupStatesOf = (tx: Transaction, teamIds: readonly string[]) =>
  Effect.gen(function* () {
    if (teamIds.length === 0) return new Map<string, string>()

    const defaults = yield* tx
      .select({ teamId: taskTeams.teamId, defaultStateId: taskTeams.defaultStateId })
      .from(taskTeams)
      .where(inArray(taskTeams.teamId, [...teamIds]))

    const pickups = yield* tx
      .select({ id: workflowStates.id, teamId: workflowStates.teamId, pickup: workflowStates.agentPickup })
      .from(workflowStates)
      .where(and(inArray(workflowStates.teamId, [...teamIds]), eq(workflowStates.agentPickup, true)))
      .orderBy(asc(workflowStates.position))

    return new Map(
      teamIds.flatMap(teamId => {
        const pickup = preferredPickup(
          pickups.filter(state => state.teamId === teamId),
          defaults.find(team => team.teamId === teamId)?.defaultStateId
        )

        return pickup === undefined ? [] : [[teamId, pickup.id] as const]
      })
    )
  })
