import { createId, safeFailureSummary, type Redact, type Run, type WorkUnitLeaseInput } from '@kitman/core'
import { mergeTurnResource } from '@kitman/core/resource-claim'
import {
  DefaultHoursPerPriorityLevel,
  NoPriority,
  OverdueDrainMultiple,
  ThroughputWindowHours
} from '@kitman/core/run-queue'
import { currentDate } from '@kitman/core/time'
import {
  kits,
  kitVersions,
  questions,
  resourceClaims,
  runnerReplicas,
  runnerWorkspaceAttachments,
  stepAttempts,
  tasks,
  teamDeliverySettings,
  teams,
  runs,
  workUnits,
  type WorkUnitKind
} from '@kitman/db'
import { runContextNotPrivate, runReadByEveryReaderOf, runTeamNotPrivate } from '@kitman/db/team-reader'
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
  lte,
  not,
  or,
  sql,
  type SQL
} from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { attachedWork, leaseHolderServes, unpausedRun } from '../runner-eligibility'
import { KitmanDb, type KitmanDbValue } from '../db'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { servedProtocolVersions } from '../kit.store'
import { heldLeaseWhere, holdsLease, leaseExpiry, nextFencingToken } from '../lease'
import type { Transaction } from '../program-journal'
import { ObjectStorage } from '../object-storage'
import { SecretStore } from '../secret.store'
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

  /** Strips the Run's Secret values from what is about to be stored. */
  const redactorFor = (runId: string) =>
    secretStore === undefined ? Effect.succeed<Redact>(json => json) : secretStore.redactor(runId)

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

  return { db, taskCommands, missionGate, noticed, redactorFor, cutRedactorFor, storedFailureSummary, objects }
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

/** Fails unless the locked Work Unit is active and `lease` still holds it, for a Runner that still serves it. */
export const requireHeld = (
  unit: typeof workUnits.$inferSelect & { readonly holderServes: boolean },
  lease: ProgramLease
) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    if (
      unit.status !== 'active' ||
      !unit.holderServes ||
      !holdsLease(unit, claimOf(lease)) ||
      unit.leaseExpiresAt === null ||
      unit.leaseExpiresAt.getTime() <= now.getTime()
    )
      return yield* staleLease()

    return unit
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

/**
 * Whether the RunnerReplica can take another lease, counted from the leases it holds now. The lock on its row makes
 * claims racing on its slots count one at a time, so call this before choosing a Work Unit to lease.
 */
export const replicaHasRoom = (tx: Transaction, runnerReplicaId: string, now: Date) =>
  Effect.gen(function* () {
    const [replica] = yield* tx
      .select({ capacity: runnerReplicas.capacityJson })
      .from(runnerReplicas)
      .where(eq(runnerReplicas.id, runnerReplicaId))
      .for('no key update')
      .limit(1)

    if (replica === undefined) return false
    const limit = replica.capacity?.maxConcurrentRuns

    if (limit === undefined) return true

    const [leases] = yield* tx
      .select({ held: count() })
      .from(workUnits)
      .where(
        // The status is a literal so a cached plan still reads the partial lease index, not every row.
        and(
          sql`${workUnits.status} = 'active'`,
          isNotNull(workUnits.leaseId),
          eq(workUnits.leaseRunnerReplicaId, runnerReplicaId),
          gt(workUnits.leaseExpiresAt, now)
        )
      )

    return (leases?.held ?? 0) < limit
  })

export const leaseWorkUnit = (
  tx: Transaction,
  unit: typeof workUnits.$inferSelect,
  claim: {
    readonly runnerId: string
    readonly runnerReplicaId: string
    readonly capacitySlot: string
    readonly idempotencyKey: string
    readonly leaseDurationSeconds?: number
  },
  now: Date
) =>
  Effect.gen(function* () {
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

/**
 * Gives a lease back and counts the crashes in a row. The crash that reaches `maxProgramCrashes`, or one of a program
 * Kitman refuses, keeps the lease, so its holder can finish the Run under it: `exhausted`, and `refused` says why.
 */
export const releaseLease = (db: KitmanDbValue, lease: ProgramLease, kind: WorkUnitKind, crashed = false) =>
  db.transaction(tx =>
    Effect.gen(function* () {
      const unit = yield* requireLease(tx, lease, kind)
      const now = yield* currentDate
      const consecutiveCrashes = crashed ? unit.consecutiveCrashes + 1 : 0
      const refused = crashed && kind === 'orchestration' ? yield* programRefusal(tx, unit.runId) : undefined
      const exhausted = refused !== undefined || consecutiveCrashes >= maxProgramCrashes
      yield* tx
        .update(workUnits)
        .set({ ...(exhausted ? undefined : noLease), consecutiveCrashes, updatedAt: now })
        .where(eq(workUnits.id, lease.workUnitId))

      return { exhausted, refused, runId: unit.runId }
    })
  )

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
      .select({ runId: workUnits.runId, parentRunId: runs.parentRunId })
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

/** Locks the program's Run and its lease, and checks the Run was granted `capability`. */
export const requireGranted = (tx: Transaction, lease: ProgramLease, capability: string) =>
  Effect.gen(function* () {
    const { run } = yield* requireRunLease(tx, lease)

    if (!(run.grantedCapabilities ?? []).includes(capability))
      return yield* new ApplicationError(
        'capability_denied',
        `This Run was not granted the "${capability}" capability its Loop needs for this Step`
      )

    return run
  })

/** Work in the Runner's Teams; a Run without a Team goes to Workspace-wide Runners or its requester's personal Runner. */
export type TeamReach = {
  readonly workspaceId: string
  readonly teamIds: readonly string[]
  readonly everyTeam?: boolean | undefined
  readonly wholeWorkspace?: boolean | undefined
  /** The personal Runner also serves `attachedWork` of its owner, in the Workspaces they attached it to. */
  readonly attached?: boolean | undefined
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

/** The Work Unit's `hoursPerPriorityLevel` in `QueuedWork`: its Team's, or the default. */
export const claimHoursPerPriorityLevel = sql<number>`coalesce((
  SELECT ${teamDeliverySettings.hoursPerPriorityLevel} FROM ${teamDeliverySettings}
  WHERE ${teamDeliverySettings.teamId} = ${workUnits.teamId}
), ${sql.raw(String(DefaultHoursPerPriorityLevel))})`.mapWith(Number)

/** `agedUrgency` in SQL: the priority, one level more urgent for each period the Work Unit has waited by `now`. */
export const claimUrgency = (now: Date) =>
  sql<number>`greatest(1, ${claimPriority} - floor(
    greatest(0, extract(epoch FROM (${now.toISOString()}::timestamp - ${workUnits.createdAt})))
      / (3600 * ${claimHoursPerPriorityLevel})
  ))::int`.mapWith(Number)

/**
 * A Work Unit `queued` (its Run `queued_run`) counts in `QueueThroughput.queued` at `now`: live and queued for a slot,
 * excluding paused Runs, completed Runs' Judgements, and agent Steps parked on an open Question.
 */
const queuedUnit = (now: Date, unit = 'queued', run = 'queued_run') => {
  const queued = sql.raw(unit)

  return sql`${queued}.status = 'active'
    AND ${sql.raw(run)}.status = 'running'
    AND ${unpausedRun(sql`${queued}.run_id`)}
    AND (${queued}.lease_expires_at IS NULL OR ${queued}.lease_expires_at <= ${now.toISOString()}::timestamp)
    AND (
      ${queued}.kind <> 'agent_step'
      OR EXISTS (
        SELECT 1 FROM ${stepAttempts} AS queued_attempt
        WHERE queued_attempt.id = ${queued}.id
          AND queued_attempt.status = 'waiting'
          AND queued_attempt.deferred_name IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM ${questions} AS queued_question
            WHERE queued_question.run_id = queued_attempt.run_id
              AND queued_question.status = 'open'
              AND queued_question.step_key = queued_attempt.step_key
              AND queued_question.step_attempt_id IS NOT NULL
          )
      )
    )`
}

/** A Work Unit `served` counts in `QueueThroughput.served` at `now`: it completed or failed in the window before. */
const servedUnit = (now: Date, unit = 'served') => {
  const served = sql.raw(unit)

  return sql`${served}.status IN ('completed', 'failed')
    AND ${served}.settled_at > ${now.toISOString()}::timestamp - make_interval(hours => ${sql.raw(String(ThroughputWindowHours))})
    AND ${served}.settled_at <= ${now.toISOString()}::timestamp`
}

/**
 * `QueueThroughput.queued` in SQL: the Work Unit's Workspace's live Work Units queued for a slot at `now` that every
 * reader of the Work Unit may read. It counts again for each row, so a claim's order reads `claimQueueTallies`.
 */
export const claimQueued = (now: Date) =>
  sql<number>`(
  SELECT count(*) FROM ${workUnits} AS queued
  JOIN ${runs} AS queued_run ON queued_run.id = queued.run_id
  WHERE queued.workspace_id = ${workUnits.workspaceId}
    AND ${queuedUnit(now)}
    AND ${runReadByEveryReaderOf('queued_run', { runId: workUnits.runId, teamId: workUnits.teamId })}
)`.mapWith(Number)

/**
 * `QueueThroughput.served` in SQL: the Work Unit's Workspace's Work Units settled in the window before `now` that
 * every reader of the Work Unit may read. It counts again for each row, so a claim's order reads `claimQueueTallies`.
 */
export const claimServed = (now: Date) =>
  sql<number>`(
  SELECT count(*) FROM ${workUnits} AS served
  JOIN ${runs} AS served_run ON served_run.id = served.run_id
  WHERE served.workspace_id = ${workUnits.workspaceId}
    AND ${servedUnit(now)}
    AND ${runReadByEveryReaderOf('served_run', { runId: workUnits.runId, teamId: workUnits.teamId })}
)`.mapWith(Number)

/** Whose queues a claim orders by: its Runner's Workspace's, and those of the Workspaces the Runner is attached to. */
export interface ClaimScope {
  readonly workspaceId: string
  readonly runnerId: string
}

/** An array, not an OR with a sublink, so Postgres seeks the Workspace-leading indexes of `work_units`. */
const inClaimScope = (workspaceId: SQL, scope: ClaimScope) =>
  sql`${workspaceId} = ANY(ARRAY(
    SELECT ${scope.workspaceId}::text
    UNION
    SELECT attachment.workspace_id FROM ${runnerWorkspaceAttachments} AS attachment
    WHERE attachment.runner_id = ${scope.runnerId}
  ))`

/** A key of `claimQueueTallies`: a JSON array's text, so one id cannot run into the next. */
const tallyKey = (...parts: SQL[]) => sql`jsonb_build_array(${sql.join(parts, sql`, `)})::text`

type TallySide = 'queued' | 'served'

const side = (counted: TallySide) => sql`${counted}::text`

/**
 * The queued and served Work Units of the scope's Workspaces at `now`, tallied once for a whole query: correlated with
 * no row, Postgres computes it once (an InitPlan) rather than for each Work Unit it orders. For each Workspace and
 * side it holds the Work Units of Runs every reader may read (`shared`); for each private Team, those of its Runs every
 * reader of the Team may read (`team`); and for each Run some readers may not read, its Work Units (`run`) and, when
 * every reader of its Team may read it, that Team (`runTeam`).
 */
const claimQueueTallies = (now: Date, scope: ClaimScope) => sql`(
  WITH counted AS (
    SELECT CASE WHEN unit.status = 'active' THEN ${side('queued')} ELSE ${side('served')} END AS side,
      unit.workspace_id, unit.run_id, counted_run.team_id, count(*) AS units,
      (${runTeamNotPrivate('counted_run')} AND ${runContextNotPrivate('counted_run')}) AS shared,
      (NOT ${runTeamNotPrivate('counted_run')} AND ${runContextNotPrivate('counted_run')}) AS team_shared
    FROM ${workUnits} AS unit
    JOIN ${runs} AS counted_run ON counted_run.id = unit.run_id
    WHERE ${inClaimScope(sql`unit.workspace_id`, scope)}
      AND ((${queuedUnit(now, 'unit', 'counted_run')}) OR (${servedUnit(now, 'unit')}))
    GROUP BY 1, unit.workspace_id, unit.run_id, counted_run.id
  )
  SELECT coalesce(jsonb_object_agg(tally.key, tally.value), '{}'::jsonb) FROM (
    SELECT ${tallyKey(sql`counted.side`, sql`'shared'`, sql`counted.workspace_id`)} AS key, to_jsonb(sum(counted.units)) AS value
    FROM counted WHERE counted.shared
    GROUP BY counted.side, counted.workspace_id
    UNION ALL
    SELECT ${tallyKey(sql`counted.side`, sql`'team'`, sql`counted.workspace_id`, sql`counted.team_id`)}, to_jsonb(sum(counted.units))
    FROM counted WHERE counted.team_shared
    GROUP BY counted.side, counted.workspace_id, counted.team_id
    UNION ALL
    SELECT ${tallyKey(sql`counted.side`, sql`'run'`, sql`counted.workspace_id`, sql`counted.run_id`)}, to_jsonb(counted.units)
    FROM counted WHERE NOT counted.shared
    UNION ALL
    SELECT ${tallyKey(sql`counted.side`, sql`'runTeam'`, sql`counted.workspace_id`, sql`counted.run_id`)}, to_jsonb(counted.team_id)
    FROM counted WHERE counted.team_shared
  ) AS tally
)`

/**
 * `claimQueued` or `claimServed` of the Work Unit, read from `tallies`: what every reader may read, its Team's when
 * private, and its own Run's Work Units unless its Team's tally holds them already.
 */
const talliedFor = (tallies: SQL, counted: TallySide) => {
  const tally = (kind: string, ...ids: SQL[]) =>
    sql`(${tallies} ->> ${tallyKey(side(counted), sql`${kind}::text`, ...ids)})`

  const workspace = sql`${workUnits.workspaceId}`
  const team = sql`${workUnits.teamId}`
  const run = sql`${workUnits.runId}`

  return sql`(coalesce(${tally('shared', workspace)}::bigint, 0)
    + coalesce(${tally('team', workspace, team)}::bigint, 0)
    + CASE WHEN ${tally('runTeam', workspace, run)} = ${team} THEN 0 ELSE coalesce(${tally('run', workspace, run)}::bigint, 0) END)`
}

/**
 * `overdueSince` in SQL: when the Work Unit became overdue by `overdueAfterMillis`, or null while it is not. The
 * queue it is overdue in is tallied once a query, for every Work Unit of `scope`.
 */
export const claimOverdueSince = (now: Date, scope: ClaimScope) =>
  sql<Date | null>`(
  SELECT CASE WHEN bound.at <= ${now.toISOString()}::timestamp THEN bound.at END
  FROM (
    SELECT ${workUnits.createdAt} + make_interval(secs => least(
      ${sql.raw(String(NoPriority))} * 3600.0 * ${claimHoursPerPriorityLevel},
      ${sql.raw(String(OverdueDrainMultiple))} * ${talliedFor(sql`queue.tallies`, 'queued')}
        * ${sql.raw(String(ThroughputWindowHours * 3600))}.0 / nullif(${talliedFor(sql`queue.tallies`, 'served')}, 0)
    )) AS at
    -- OFFSET 0 keeps Postgres from inlining the tallies into each of their uses, each its own InitPlan.
    FROM (SELECT ${claimQueueTallies(now, scope)} AS tallies OFFSET 0) AS queue
  ) AS bound
)`.mapWith(workUnits.createdAt)

/**
 * Whether the Work Unit's Run, or a Run above it, ships merged work: a Release, or a Run holding a branch's merge turn.
 * Read at the claim, as a Run takes and lets go of the turn while it waits.
 */
export const claimShips = sql<boolean>`EXISTS (
  WITH RECURSIVE lineage AS (
    SELECT run.id, run.parent_run_id, run.role FROM ${runs} run WHERE run.id = ${workUnits.runId}
    UNION ALL
    SELECT parent.id, parent.parent_run_id, parent.role FROM ${runs} parent JOIN lineage ON parent.id = lineage.parent_run_id
  )
  SELECT 1 FROM lineage
  WHERE lineage.role = 'release' OR EXISTS (
    SELECT 1 FROM ${resourceClaims} turn
    WHERE turn.run_id = lineage.id AND turn.resource LIKE ${`${mergeTurnResource(undefined, '')}%`}
  )
)`.mapWith(Boolean)

/**
 * `compareClaimOrder` in SQL at `now`: ship what is merged, finish what is started, then overdue work by when it became
 * overdue, then the Task's priority, then the most aged urgency, then the oldest.
 */
export const claimOrderBy = (now: Date, scope: ClaimScope, overdueSince: SQL = claimOverdueSince(now, scope)) =>
  [
    desc(claimShips),
    asc(workUnits.claimRank),
    asc(overdueSince),
    asc(claimPriority),
    asc(claimUrgency(now)),
    asc(workUnits.rootRunCreatedAt),
    asc(workUnits.createdAt),
    asc(workUnits.id)
  ] as const

export const reachesEveryTeam = (input: TeamReach) => input.everyTeam === true || input.wholeWorkspace === true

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
 * A Work Unit the Runner reaches: in its own Workspace by `reaches`, or `inTeams` without `teamless`; with `attached`,
 * also `attachedWork` of its owner, `teamless` or not.
 */
export const reachedWorkUnit = (
  tx: Pick<Transaction, 'select'>,
  input: TeamReach & { readonly runnerId: string; readonly personalOwnerUserId?: string | undefined },
  teamless: boolean
) => {
  const own = and(
    eq(workUnits.workspaceId, input.workspaceId),
    teamless ? reaches(tx, workUnits.teamId, workUnits.runId, input) : inTeams(tx, workUnits.teamId, input)
  )

  return input.attached !== true || input.personalOwnerUserId === undefined
    ? own
    : or(own, attachedWork(input.runnerId, input.personalOwnerUserId, workUnits))
}

/** A held lease to take back: it ran out, or its Runner no longer serves the Work Unit. */
export const lapsedLease = (now: Date) =>
  and(isNotNull(workUnits.leaseId), or(lte(workUnits.leaseExpiresAt, now), not(leaseHolderServes(workUnits))))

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

export const unsettledStatuses: readonly Run['status'][] = ['pending', 'running', 'blocked']
