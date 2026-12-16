import { firstHoldToEnd, offeredChoice, type AgentChoice, type RunWaiting } from '@kitman/core'
import {
  claimRankOf,
  queuePlaces,
  reasonWithSlotsHeld,
  slotsHeld,
  diskLowWords,
  hostPressureWords,
  updateDrainWords,
  type FullRunner
} from '@kitman/core/run-queue'
import {
  kitVersions,
  runs,
  runVerifications,
  stepAttempts,
  workUnits,
  type ProgramStepLaunch,
  type WorkUnitKind
} from '@kitman/db'
import { and, eq, inArray, isNotNull, isNull, lte, ne, notExists, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from '../db'
import { unpausedRun } from '../runner-eligibility'
import {
  ableRunners,
  acceptingReplicasOf,
  claimantsOf,
  drainingForUpdate,
  heldBackByHostPressure,
  pausedForDiskLow,
  drainWaits,
  onlineRunnersIn,
  runsHeldBy,
  takesNeed,
  unrunnable,
  verificationNeed,
  verificationNeedColumns,
  type HeldRun,
  type WorkNeed
} from '../runner-fit'
import { parkedOnQuestion } from './agent-steps'
import { liveHolds, openChoices, passedOver, quotaWait, stepChoices } from './quota-wait'
import { claimHoursPerPriorityLevel, claimPriority, claimShips } from './shared'

type QueueEntry = Extract<RunWaiting, { kind: 'queue' }>

/** The Harnesses an agent Step may launch on, as `offeredAttempt` reads its choices; null for the default. */
export const stepHarnesses = sql<readonly (string | null)[] | null>`CASE
  WHEN ${stepAttempts.startedAt} IS NOT NULL AND ${workUnits.leaseId} IS NULL
    THEN jsonb_build_array(${stepAttempts.launchJson}->'harness')
  ELSE coalesce(
    (SELECT jsonb_agg(choice.value->'harness') FROM jsonb_array_elements(${stepAttempts.launchJson}->'choices') AS choice(value)),
    jsonb_build_array(${stepAttempts.launchJson}->'harness')
  )
END`

const launchedChoice = sql`jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
  'harness', ${stepAttempts.launchJson}->'harness',
  'model', ${stepAttempts.launchJson}->'model'
)))`

/** What an agent Step may launch on, as `offeredAttempt` reads its choices. */
const launchable = sql<readonly AgentChoice[]>`CASE
  WHEN ${stepAttempts.startedAt} IS NOT NULL AND ${workUnits.leaseId} IS NULL THEN ${launchedChoice}
  ELSE coalesce(${stepAttempts.launchJson}->'choices', ${launchedChoice})
END`

/** The Run's Loop reaches the open network, so a shared Runner runs its orchestration only in docker. */
const openNetwork = sql<boolean>`coalesce(jsonb_path_exists(${kitVersions.declarationsJson}, '$.loops[*] ? (@.id == $loop && @.network == "open")', jsonb_build_object('loop', ${runs.loopId}::text)), false)`

const stepLaunch = (row: {
  readonly choices: readonly AgentChoice[]
  readonly failedToStart: NonNullable<ProgramStepLaunch['failedToStart']> | null
  readonly cannotServe: NonNullable<ProgramStepLaunch['cannotServe']> | null
}) => ({
  choices: row.choices,
  ...(row.failedToStart === null ? undefined : { failedToStart: row.failedToStart }),
  ...(row.cannotServe === null ? undefined : { cannotServe: row.cannotServe })
})

const workNeed = (
  row: Parameters<typeof stepLaunch>[0] & {
    readonly kind: WorkUnitKind
    readonly sandbox: string | null
    readonly appliesChange: boolean | null
    readonly openNetwork: boolean
    readonly deploy: boolean
    readonly deployScriptFound: boolean
    readonly measure: boolean
    readonly resolve: boolean
    readonly versions: boolean
    readonly compare: boolean
    readonly command: boolean
    readonly profile: boolean
    readonly isolated: boolean
    readonly requestedByUserId: string | null
  }
): WorkNeed => {
  switch (row.kind) {
    case 'orchestration':
      return { kind: 'orchestration', openNetwork: row.openNetwork }
    case 'agent_step':
      return {
        kind: 'agent_step',
        harnesses: openChoices(stepLaunch(row)).map(choice => choice.harness ?? null),
        sandbox: row.sandbox,
        ...(row.appliesChange === true ? { capability: 'applyChange' } : undefined)
      }
    case 'verification':
      return verificationNeed(row)
  }
}

/**
 * The Runs' work that waits for a Runner slot, each with its place among such work of its Team. A dev version's work
 * counts only for its author's own work, as only their personal Runner takes it. A place is the order claims follow
 * at `now`, not a promise of which Runner takes it.
 */
export const queuedWork = (db: KitmanDbValue, runIds: readonly string[], now: Date) =>
  Effect.gen(function* () {
    const workspaces = db
      .select({ id: runs.workspaceId })
      .from(runs)
      .where(inArray(runs.id, [...runIds]))

    const rows = yield* db
      .select({
        id: workUnits.id,
        runId: workUnits.runId,
        workspaceId: workUnits.workspaceId,
        teamId: workUnits.teamId,
        devFor: kitVersions.deployedForUserId,
        devIn: kitVersions.workspaceId,
        devStatus: kitVersions.status,
        kind: workUnits.kind,
        claimRank: workUnits.claimRank,
        ships: claimShips,
        priority: claimPriority,
        hoursPerPriorityLevel: claimHoursPerPriorityLevel,
        rootRunCreatedAt: workUnits.rootRunCreatedAt,
        createdAt: workUnits.createdAt,
        step: stepAttempts.stepKey,
        check: runVerifications.step,
        choices: launchable,
        failedToStart: sql<NonNullable<
          ProgramStepLaunch['failedToStart']
        > | null>`${stepAttempts.launchJson}->'failedToStart'`,
        cannotServe: sql<NonNullable<
          ProgramStepLaunch['cannotServe']
        > | null>`${stepAttempts.launchJson}->'cannotServe'`,
        sandbox: sql<string | null>`${stepAttempts.launchJson}->>'sandbox'`,
        appliesChange: sql<boolean | null>`${stepAttempts.launchJson}->'applyChange' IS NOT NULL`,
        openNetwork,
        ...verificationNeedColumns
      })
      .from(workUnits)
      .innerJoin(runs, eq(runs.id, workUnits.runId))
      .leftJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
      .leftJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
      .leftJoin(runVerifications, eq(runVerifications.id, workUnits.id))
      .where(
        and(
          inArray(workUnits.workspaceId, workspaces),
          eq(workUnits.status, 'active'),
          eq(runs.status, 'running'),
          unpausedRun(workUnits.runId),
          or(isNull(workUnits.leaseExpiresAt), lte(workUnits.leaseExpiresAt, now)),
          or(
            ne(workUnits.kind, 'agent_step'),
            and(
              eq(stepAttempts.status, 'waiting'),
              isNotNull(stepAttempts.deferredName),
              notExists(parkedOnQuestion(db))
            )
          )
        )
      )

    const queued = rows.map(row => ({
      ...row,
      rank: claimRankOf(row.claimRank, row.ships),
      heldFor: row.devStatus === 'dev' ? row.devFor : null,
      heldIn: row.devStatus === 'dev' ? row.devIn : null
    }))

    type Queued = (typeof queued)[number]

    const laneOf = (row: Queued) => JSON.stringify([row.workspaceId, row.teamId, row.heldFor])

    const sharesRunners = (row: Queued, other: Queued) =>
      row.workspaceId === other.workspaceId &&
      row.teamId === other.teamId &&
      (other.heldFor === null || other.heldFor === row.heldFor)

    const wanted = new Set(runIds)

    const onlineIn = yield* onlineRunnersIn(
      db,
      queued.filter(row => wanted.has(row.runId)),
      now
    )

    const onlineIds = [...new Set([...onlineIn.values()].flatMap(online => online.map(runner => runner.id)))]

    const holds =
      onlineIds.length > 0 && queued.some(row => row.kind === 'agent_step') ? yield* liveHolds(db, onlineIds, now) : []

    const readQuotaUntil = (row: Queued) => {
      const need = workNeed(row)

      if (need.kind !== 'agent_step') return undefined
      const launch = stepLaunch(row)
      const choices = stepChoices(launch)
      const claimants = claimantsOf(onlineIn.get(row.workspaceId) ?? [], row, need)

      const holdsOn = (runner: (typeof claimants)[number]) => [
        ...holds.filter(hold => hold.runnerId === runner.id),
        ...passedOver(launch, now)
      ]

      if (claimants.some(runner => offeredChoice(runner.capabilities, choices, holdsOn(runner)) !== undefined))
        return undefined

      const first = claimants
        .flatMap(runner => firstHoldToEnd(runner.capabilities, choices, holdsOn(runner)) ?? [])
        .toSorted((a, b) => a.until.localeCompare(b.until))[0]

      return first?.reason === 'out_of_quota' ? first.until : quotaWait(launch, now)?.toISOString()
    }

    const quotaUntilById = new Map<string, string | undefined>()

    const quotaUntilOf = (row: Queued) => {
      if (!quotaUntilById.has(row.id)) quotaUntilById.set(row.id, readQuotaUntil(row))

      return quotaUntilById.get(row.id)
    }

    const placesOf = (row: Queued) =>
      queuePlaces(
        now,
        queued.filter(other => sharesRunners(row, other) && (other.id === row.id || quotaUntilOf(other) === undefined))
      )

    const placesByLane = new Map<string, ReturnType<typeof queuePlaces>>()
    const byRun = new Map<string, QueueEntry[]>()

    const unrunnableOf = (row: Queued) => {
      const why = unrunnable(onlineIn.get(row.workspaceId) ?? [], row, workNeed(row))?.why

      return why === undefined ? undefined : { unrunnable: why }
    }

    const drainingFor = new Map<
      QueueEntry,
      { readonly runners: ReturnType<typeof drainingForUpdate>; readonly work: Queued }
    >()

    const acceptingReplicas = yield* acceptingReplicasOf(db, onlineIds, now)

    const fullRunnersOf = (row: Queued): readonly FullRunner[] => {
      const need = workNeed(row)

      const taking = ableRunners(onlineIn.get(row.workspaceId) ?? [], row, need).filter(runner =>
        takesNeed(runner, need)
      )

      const full = taking.flatMap(runner => {
        const held = slotsHeld(acceptingReplicas.get(runner.id) ?? [], need.kind === 'verification')

        return held === undefined ? [] : [{ name: runner.name, ...held }]
      })

      return full.length > 0 && full.length === taking.length ? full : []
    }

    for (const row of queued) {
      if (!wanted.has(row.runId)) continue

      const quotaUntil = quotaUntilOf(row)
      const lane = laneOf(row)
      const places = (quotaUntil === undefined ? placesByLane.get(lane) : undefined) ?? placesOf(row)

      if (quotaUntil === undefined) placesByLane.set(lane, places)

      const place = places.get(row.id)

      if (place === undefined) continue

      const { movesUpAt, ...placed } = place

      const entry: QueueEntry = {
        kind: 'queue',
        name: row.step ?? row.check ?? 'program',
        workUnitId: row.id,
        rank: row.rank,
        ...placed,
        reason: reasonWithSlotsHeld(placed.reason, fullRunnersOf(row)),
        ...(movesUpAt === undefined ? undefined : { movesUpAt: movesUpAt.toISOString() }),
        ...unrunnableOf(row),
        ...(quotaUntil === undefined ? undefined : { quotaUntil })
      }

      const need = workNeed(row)
      const online = onlineIn.get(row.workspaceId) ?? []
      const diskLowRunners = entry.unrunnable === undefined ? pausedForDiskLow(online, row, need) : []

      const pressuredRunners = entry.unrunnable === undefined ? heldBackByHostPressure(online, row, need) : []

      const withDiskLow: QueueEntry = {
        ...entry,
        ...(diskLowRunners.length > 0 ? { diskLow: diskLowWords(diskLowRunners) } : undefined),
        ...(pressuredRunners.length > 0
          ? {
              hostPressure: hostPressureWords(
                pressuredRunners.map(runner => ({ name: runner.name, pressure: runner.hostPressure })),
                need.kind === 'verification' && pressuredRunners.every(runner => runner.takesWork)
              )
            }
          : undefined)
      }

      const draining = entry.unrunnable === undefined ? drainingForUpdate(online, row, need) : []

      if (draining.length > 0) drainingFor.set(withDiskLow, { runners: draining, work: row })

      byRun.set(row.runId, [...(byRun.get(row.runId) ?? []), withDiskLow])
    }

    if (drainingFor.size === 0) return byRun

    const held = yield* runsHeldBy(
      db,
      [...new Set([...drainingFor.values()].flatMap(({ runners }) => runners.map(runner => runner.id)))],
      now
    )

    const withDrains = (entry: QueueEntry): QueueEntry => {
      const draining = drainingFor.get(entry)

      if (draining === undefined) return entry

      const { work } = draining

      // As a claim names its holder: only in the waiting Run's Workspace, and in a private Team only its own.
      const seen = (run: HeldRun) =>
        run.workspaceId === work.workspaceId && (run.teamId === null || run.teamId === work.teamId || !run.privateTeam)

      return {
        ...entry,
        updating: updateDrainWords(
          draining.runners.flatMap(runner =>
            runner.updateDrain === undefined
              ? []
              : [{ name: runner.name, ...runner.updateDrain, ...drainWaits(held.get(runner.id) ?? [], seen) }]
          )
        )
      }
    }

    return new Map([...byRun].map(([runId, entries]) => [runId, entries.map(withDrains)] as const))
  })
