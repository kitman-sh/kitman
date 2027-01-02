import { canonicalSha256, enumerateScheduleCandidates, scheduleRuleText } from '@kitman/core'
import type {
  LoopSchedule,
  LoopScheduleOffer,
  OfferedSchedule,
  OfferedScheduleOptIn,
  UnboundSchedule
} from '@kitman/core/kit-declarations'
import { toDate } from '@kitman/core/time'
import { repoBindings, scheduleVersions, teams, visionMeasures } from '@kitman/db'
import { readableTeam, readableVision, TeamReader } from '@kitman/db/team-reader'
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import type { Transaction } from './program-journal'
import {
  isCurrentVersion,
  publishScheduleVersion,
  scheduleVersionFromRow,
  setScheduleEnabled
} from './schedule-version.store'

type Reader = KitmanDbValue | Transaction

type ScheduleRow = typeof scheduleVersions.$inferSelect

/** A Schedule a Loop offers; a Workspace turns it on from the Loop page. */
export type ScheduleOffer = LoopScheduleOffer

/** Where an offered Schedule is turned on: nowhere named for the Workspace, else one Team and RepoBinding. */
export type OfferedSchedulePlace = { readonly teamId?: string; readonly repoBindingId?: string }

/** One opt-in per Workspace, Loop and place; a digest, since stored ids must pass the safe-data scan. */
export const offeredScheduleId = (workspaceId: string, loopId: string, place: OfferedSchedulePlace = {}) =>
  place.teamId === undefined && place.repoBindingId === undefined
    ? canonicalSha256({ kind: 'offered_schedule', workspaceId, loopId })
    : canonicalSha256({
        kind: 'offered_schedule',
        workspaceId,
        loopId,
        teamId: place.teamId ?? null,
        repoBindingId: place.repoBindingId ?? null
      })

const week = 8 * 24 * 60 * 60_000

const placeOf = (row: ScheduleRow): OfferedSchedulePlace => ({
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  ...(row.repoBindingId === null ? undefined : { repoBindingId: row.repoBindingId })
})

/** Whether a Schedule version is an offered Schedule's opt-in: its id is the one its own Loop and place give. */
export const isOfferedOptIn = (row: ScheduleRow) =>
  row.loopId !== null && row.scheduleId === offeredScheduleId(row.workspaceId, row.loopId, placeOf(row))

const nextRunAt = (row: ScheduleRow, now: Date) => {
  const version = scheduleVersionFromRow(row)

  return enumerateScheduleCandidates({
    version,
    bindingId: version.id,
    from: now.toISOString(),
    to: toDate(now.getTime() + week).toISOString()
  }).find(candidate => candidate.scheduledAt !== undefined)?.scheduledAt
}

type NamedRecord = { readonly id: string; readonly name: string }

const timing = (from: Pick<ScheduleOffer, 'rule' | 'timezone'>) => ({
  rule: from.rule,
  timezone: from.timezone,
  ruleText: scheduleRuleText(from.rule)
})

/** The current versions of the Workspace's Schedules `where` holds for, with the Team and repository each names. */
const currentVersionsWhere = (db: Reader, workspaceId: string, where: SQL | undefined) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const rows = yield* db
      .select({
        version: scheduleVersions,
        wasOn: sql<boolean>`EXISTS (SELECT 1 FROM ${scheduleVersions} AS on_version WHERE on_version.schedule_id = ${scheduleVersions.scheduleId} AND on_version.status = 'published')`,
        team: { id: teams.id, name: teams.name },
        repository: { id: repoBindings.id, owner: repoBindings.owner, name: repoBindings.name }
      })
      .from(scheduleVersions)
      .leftJoin(teams, eq(teams.id, scheduleVersions.teamId))
      .leftJoin(repoBindings, eq(repoBindings.id, scheduleVersions.repoBindingId))
      .where(
        and(
          eq(scheduleVersions.workspaceId, workspaceId),
          where,
          isCurrentVersion(),
          readableTeam(scheduleVersions.teamId, reader),
          readableTeam(repoBindings.teamId, reader)
        )
      )

    return rows
      .map(({ repository, ...row }) => ({
        ...row,
        repository: repository === null ? null : { id: repository.id, name: `${repository.owner}/${repository.name}` }
      }))
      .toSorted(
        (a, b) =>
          (a.team?.name ?? '').localeCompare(b.team?.name ?? '') ||
          (a.repository?.name ?? '').localeCompare(b.repository?.name ?? '') ||
          (a.version.name ?? '').localeCompare(b.version.name ?? '') ||
          a.version.scheduleId.localeCompare(b.version.scheduleId)
      )
  })

type PlacedVersion = {
  readonly version: ScheduleRow
  readonly wasOn: boolean
  readonly team: NamedRecord | null
  readonly repository: NamedRecord | null
}

const placeNames = ({ team, repository }: PlacedVersion) => ({
  ...(team === null ? undefined : { team }),
  ...(repository === null ? undefined : { repository })
})

const offeredState = (offer: ScheduleOffer, optIns: readonly PlacedVersion[], now: Date): OfferedSchedule => {
  const placed = optIns.flatMap((optIn): readonly OfferedScheduleOptIn[] => {
    if (optIn.version.status !== 'published') return []
    const next = nextRunAt(optIn.version, now)

    return [
      {
        ...placeNames(optIn),
        by: optIn.version.createdByActorId,
        ...(next === undefined ? undefined : { nextRunAt: next })
      }
    ]
  })

  const soonest = placed
    .flatMap(optIn => (optIn.nextRunAt === undefined ? [] : [optIn.nextRunAt]))
    .toSorted()
    .at(0)

  return {
    ...offer,
    on: placed.length > 0,
    ...(soonest === undefined ? undefined : { nextRunAt: soonest }),
    optIns: placed
  }
}

const scopeOf = (offer: ScheduleOffer) => offer.scope ?? 'workspace'

/** The Loops a Team has, or the Workspace for `null`, each with the Schedule its Kit offers, if any. */
export type LoopsOf = (teamId: string | null) => ReadonlyMap<string, ScheduleOffer | undefined>

/** The offer an opt-in of a Team, or of the Workspace for `null`, turns on. */
const offerFor = (loopsOf: LoopsOf, teamId: string | null, loopId: string) => {
  const offer = loopsOf(teamId).get(loopId)

  return offer !== undefined && scopeOf(offer) === (teamId === null ? 'workspace' : 'team-repository')
    ? offer
    : undefined
}

/** The offer a Loop makes as `teamId` reads it. One for the Workspace starts the Workspace's Loop, so only that Loop's counts. */
const offerReadBy = (loopsOf: LoopsOf, teamId: string | null, loopId: string) => {
  const offer = loopsOf(teamId).get(loopId)

  return offer !== undefined && scopeOf(offer) === 'workspace' ? offerFor(loopsOf, null, loopId) : offer
}

const startsLoop = (loopsOf: LoopsOf, { teamId, loopId }: ScheduleRow) => loopId !== null && loopsOf(teamId).has(loopId)

const offeredEntries = (
  offer: ScheduleOffer | undefined,
  optIns: readonly PlacedVersion[],
  offerOf: (optIn: ScheduleRow) => ScheduleOffer | undefined
): readonly LoopSchedule[] => {
  const placed = optIns.flatMap((optIn): readonly Extract<LoopSchedule, { source: 'offered' }>[] => {
    if (!optIn.wasOn) return []
    const kind = optIn.team === null ? 'workspace' : 'team-repository'
    const on = optIn.version.status === 'published'

    // An opt-in fires by the rule it was turned on with; turned on again, it takes the Loop's own.
    const fires = on ? { rule: optIn.version.ruleJson, timezone: optIn.version.timezone } : offerOf(optIn.version)

    // Off where the Loop no longer offers its Schedule, it cannot be turned on again.
    if (fires === undefined) return []

    return [{ source: 'offered', ...timing(fires), state: on ? 'on' : 'off', scope: { kind, ...placeNames(optIn) } }]
  })

  return offer === undefined || placed.some(({ scope }) => scope.kind === scopeOf(offer))
    ? placed
    : [...placed, { source: 'offered', ...timing(offer), state: 'offered', scope: { kind: scopeOf(offer) } }]
}

const teamEntry = ({ version, team, repository }: PlacedVersion): readonly LoopSchedule[] =>
  team === null || version.status === 'archived'
    ? []
    : [
        {
          source: 'team',
          scheduleId: version.scheduleId,
          ...(version.name === null ? undefined : { name: version.name }),
          ...timing({ rule: version.ruleJson, timezone: version.timezone }),
          state: version.status === 'published' ? 'on' : 'off',
          scope: { kind: 'team', team, ...(repository === null ? undefined : { repository }) }
        }
      ]

export type LoopSchedules = {
  /** The Schedule the Loop offers, with every place the reader may see it turned on and when each next fires. */
  readonly schedule?: OfferedSchedule
  /** Every Schedule of the Loop the reader may see: the offered one in each place it was ever on, then the Teams' own. */
  readonly schedules: readonly LoopSchedule[]
}

/** The Schedules of each of `loopIds`, by Loop id, as `teamId` reads them, or the Workspace without one. */
export const loopSchedules = (
  db: Reader,
  input: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly loopIds: readonly string[]
    readonly loopsOf: LoopsOf
    readonly now: Date
  }
) =>
  Effect.gen(function* () {
    const byLoop = new Map(input.loopIds.map((loopId): [string, PlacedVersion[]] => [loopId, []]))

    if (byLoop.size > 0)
      for (const row of yield* currentVersionsWhere(
        db,
        input.workspaceId,
        inArray(scheduleVersions.loopId, [...byLoop.keys()])
      ))
        if (startsLoop(input.loopsOf, row.version)) byLoop.get(row.version.loopId ?? '')?.push(row)

    return new Map(
      [...byLoop].map(([loopId, rows]): [string, LoopSchedules] => {
        const offer = offerReadBy(input.loopsOf, input.teamId ?? null, loopId)
        const optIns = rows.filter(row => isOfferedOptIn(row.version))

        return [
          loopId,
          {
            ...(offer === undefined ? undefined : { schedule: offeredState(offer, optIns, input.now) }),
            schedules: [
              ...offeredEntries(offer, optIns, ({ teamId }) => offerFor(input.loopsOf, teamId, loopId)),
              ...rows.filter(row => !isOfferedOptIn(row.version)).flatMap(teamEntry)
            ]
          }
        ]
      })
    )
  })

export const schedulesOfLoop = (
  db: Reader,
  input: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly loopId: string
    readonly loopsOf: LoopsOf
    readonly now: Date
  }
) =>
  Effect.map(
    loopSchedules(db, { ...input, loopIds: [input.loopId] }),
    (byLoop): LoopSchedules => byLoop.get(input.loopId) ?? { schedules: [] }
  )

/**
 * The Schedules that name no Loop, or one their Team, or the Workspace when they have none, does not have. One that is
 * neither a Team's, an opt-in still on nor a readable measure's is left out.
 */
export const schedulesWithoutLoop = (db: Reader, workspaceId: string, loopsOf: LoopsOf) =>
  Effect.gen(function* () {
    const rows = (yield* currentVersionsWhere(db, workspaceId, ne(scheduleVersions.status, 'archived'))).filter(
      ({ version }) =>
        !startsLoop(loopsOf, version) &&
        // Off where no Loop offers it, an opt-in cannot be turned on again.
        (version.status === 'published' || !isOfferedOptIn(version))
    )

    const measures =
      rows.length === 0
        ? []
        : yield* db
            .select({
              id: visionMeasures.id,
              name: visionMeasures.name,
              visionId: visionMeasures.visionId,
              scheduleId: visionMeasures.recordScheduleId
            })
            .from(visionMeasures)
            .where(
              and(
                inArray(
                  visionMeasures.recordScheduleId,
                  rows.map(row => row.version.scheduleId)
                ),
                readableVision(visionMeasures.visionId, yield* TeamReader)
              )
            )

    const measureOf = new Map(measures.map(measure => [measure.scheduleId, measure]))

    return rows.flatMap((row): readonly UnboundSchedule[] => {
      const { version } = row
      const measure = measureOf.get(version.scheduleId)
      const offered = isOfferedOptIn(version)

      if (row.team === null && measure === undefined && !offered) return []
      const name = version.name ?? measure?.name

      return [
        {
          scheduleId: version.scheduleId,
          ...(name === undefined ? undefined : { name }),
          ...placeNames(row),
          ...(version.loopId === null ? undefined : { loopId: version.loopId }),
          ...(offered ? { offered } : undefined),
          ...(measure === undefined ? undefined : { measure: { id: measure.id, visionId: measure.visionId } }),
          ...timing({ rule: version.ruleJson, timezone: version.timezone }),
          state: version.status === 'published' ? 'on' : 'off'
        }
      ]
    })
  })

/**
 * The place a Schedule turns on or off: the Workspace for a `workspace` offer; for a `team-repository` one, a Team of
 * the Workspace and, when turning it on, an active RepoBinding attached to that Team.
 */
const offeredSchedulePlace = (
  tx: Transaction,
  input: OfferedSchedulePlace & {
    readonly workspaceId: string
    readonly offer: ScheduleOffer
    readonly on: boolean
  }
) =>
  Effect.gen(function* () {
    if (scopeOf(input.offer) === 'workspace') {
      if (input.teamId !== undefined || input.repoBindingId !== undefined)
        return yield* new ApplicationError(
          'schedule_scope_workspace',
          "This Loop's Schedule turns on for the whole Workspace; it takes no Team or repository"
        )

      return {}
    }

    const { teamId, repoBindingId } = input

    if (teamId === undefined)
      return yield* new ApplicationError(
        'schedule_team_required',
        "This Loop's Schedule turns on for one Team and repository; name the Team"
      )

    if (repoBindingId === undefined)
      return yield* new ApplicationError(
        'schedule_repository_required',
        "This Loop's Schedule turns on for one Team and repository; name the repository"
      )

    const [team] = yield* tx
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.organizationId, input.workspaceId)))
      .limit(1)

    if (team === undefined)
      return yield* new ApplicationError('team_not_in_workspace', `Team "${teamId}" is not in this Workspace`)

    const [binding] = yield* tx
      .select({ id: repoBindings.id })
      .from(repoBindings)
      .where(
        and(
          eq(repoBindings.id, repoBindingId),
          eq(repoBindings.workspaceId, input.workspaceId),
          ...(input.on ? [eq(repoBindings.teamId, teamId), eq(repoBindings.status, 'active')] : [])
        )
      )
      .limit(1)

    if (binding === undefined)
      return yield* input.on
        ? new ApplicationError(
            'repo_binding_not_in_team',
            `RepoBinding "${repoBindingId}" is not an active repository of Team "${teamId}"`
          )
        : new ApplicationError(
            'repo_binding_not_in_workspace',
            `RepoBinding "${repoBindingId}" is not in this Workspace`
          )

    return { teamId, repoBindingId }
  })

/**
 * Turns the offered Schedule on or off in one place with a version by `userId`, whom its scheduled Runs then act for;
 * every other place keeps its own. An opt-in turns off whatever the Loop offers now and wherever its repository went.
 */
export const setOfferedSchedule = (
  tx: Transaction,
  input: OfferedSchedulePlace & {
    readonly workspaceId: string
    readonly loopId: string
    readonly offer: ScheduleOffer | undefined
    readonly on: boolean
    readonly userId: string
  }
) =>
  Effect.gen(function* () {
    if (!input.on) {
      const stopped = yield* setScheduleEnabled(tx, {
        scheduleId: offeredScheduleId(input.workspaceId, input.loopId, input),
        teamId: input.teamId ?? null,
        enabled: false,
        userId: input.userId
      })

      if (stopped !== undefined) return stopped
    }

    const { offer } = input

    if (offer === undefined) return yield* new ApplicationError('schedule_not_offered', 'This Loop offers no Schedule')

    const place = yield* offeredSchedulePlace(tx, { ...input, offer })

    return yield* publishScheduleVersion(tx, {
      scheduleId: offeredScheduleId(input.workspaceId, input.loopId, place),
      workspaceId: input.workspaceId,
      ...place,
      loopId: input.loopId,
      timezone: offer.timezone,
      rule: offer.rule,
      // A fire missed while Kitman was down runs once when it is back.
      misfirePolicy: 'fire_once',
      overlapPolicy: 'skip',
      maxCatchUp: 1,
      misfireGraceSeconds: 300,
      actor: { actorType: 'human', actorId: input.userId },
      status: input.on ? 'published' : 'disabled'
    })
  })
