import { createId, type ActorType, type ScheduleVersion } from '@kitman/core'
import {
  recordDrift,
  scheduleTeam,
  scheduleRecord,
  type OwnedRecord,
  type KitDeclarations,
  type RecordDrift,
  type KitPlanScope,
  type ScheduleRecord
} from '@kitman/core/kit-declarations'
import { kitRecords, scheduleVersions, taskTeams } from '@kitman/db'
import { and, asc, eq, inArray, ne } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import type { Transaction } from './program-journal'
import { publishScheduleVersion } from './schedule-version.store'

type Reader = KitmanDbValue | Transaction

type ScheduleRow = typeof scheduleVersions.$inferSelect

type Actor = { readonly actorType: ActorType; readonly actorId: string }

/** How far a Kit's new Schedule catches up after downtime; a declaration does not set it. */
const declaredMaxCatchUp = 5

const recordOf = (row: ScheduleRow): ScheduleRecord => ({
  ...(row.name === null ? undefined : { name: row.name }),
  loop: row.loopId ?? '',
  teamId: row.teamId ?? '',
  input: row.inputJson ?? {},
  rule: row.ruleJson,
  timezone: row.timezone,
  misfire: row.misfirePolicy,
  overlap: row.overlapPolicy,
  status: row.status === 'draft' ? 'published' : row.status
})

/** Each Schedule's versions, oldest first, drafts left out. */
const histories = (rows: readonly ScheduleRow[]) => {
  const bySchedule = new Map<string, ScheduleRow[]>()

  for (const row of rows.filter(row => row.status !== 'draft').toSorted((a, b) => a.version - b.version)) {
    const versions = bySchedule.get(row.scheduleId)

    if (versions === undefined) bySchedule.set(row.scheduleId, [row])
    else versions.push(row)
  }

  return bySchedule
}

/** Where a Kit's Schedules go: its Team, or the Workspace's Teams by slug. */
export const planScope = (db: Reader, scope: { readonly workspaceId: string; readonly teamId?: string | undefined }) =>
  Effect.gen(function* () {
    if (scope.teamId !== undefined) return { layer: 'team', teamId: scope.teamId } satisfies KitPlanScope

    const rows = yield* db
      .select({ id: taskTeams.teamId, key: taskTeams.key })
      .from(taskTeams)
      .where(eq(taskTeams.workspaceId, scope.workspaceId))

    return { layer: 'workspace', teams: new Map(rows.map(row => [row.key, row.id])) } satisfies KitPlanScope
  })

/**
 * The Schedules a deploy plan reads: those `kitId` owns with their history, those no Kit owns, and those
 * outside the Kit that name a Loop.
 */
export const scheduleSnapshot = (
  db: Reader,
  scope: { readonly workspaceId: string; readonly teamId?: string | undefined },
  kitId: string | undefined
) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select()
      .from(scheduleVersions)
      .where(
        and(
          eq(scheduleVersions.workspaceId, scope.workspaceId),
          scope.teamId === undefined ? undefined : eq(scheduleVersions.teamId, scope.teamId)
        )
      )
      .orderBy(asc(scheduleVersions.version))

    const scheduleIds = [...new Set(rows.map(row => row.scheduleId))]

    const records =
      scheduleIds.length === 0
        ? []
        : yield* db
            .select()
            .from(kitRecords)
            .where(and(eq(kitRecords.kind, 'schedule'), inArray(kitRecords.recordId, scheduleIds)))

    const history = histories(rows)
    const ownedHere = records.filter(record => record.kitId === kitId)
    const ownedAnywhere = new Set(records.map(record => record.recordId))
    const ownedHereIds = new Set(ownedHere.map(record => record.recordId))

    const live = [...history.entries()].flatMap(([id, versions]) => {
      const latest = versions.at(-1)

      return latest === undefined || latest.status === 'archived' ? [] : [{ id, row: latest }]
    })

    return {
      owned: ownedHere.map((record): OwnedRecord<ScheduleRecord> => ({
        key: record.key,
        id: record.recordId,
        // SAFETY: a deploy stores `deployedJson` from a ScheduleRecord.
        deployed: record.deployedJson as ScheduleRecord,
        history: (history.get(record.recordId) ?? []).map(row => ({
          value: recordOf(row),
          by: { actorType: row.createdByActorType, actorId: row.createdByActorId },
          at: row.createdAt.toISOString()
        }))
      })),
      unowned: live.flatMap(({ id, row }) => (ownedAnywhere.has(id) ? [] : [{ id, value: recordOf(row) }])),
      outside: live.flatMap(({ id, row }) =>
        ownedHereIds.has(id) || row.loopId === null
          ? []
          : [{ record: `Schedule "${row.name ?? id}"`, loop: row.loopId }]
      )
    }
  })

/** The drift of every Schedule a Kit owns. */
export const ownedScheduleDrift = (
  db: Reader,
  scope: { readonly workspaceId: string; readonly teamId?: string | undefined },
  kitId: string
): Effect.Effect<
  {
    readonly records: readonly { readonly key: string; readonly id: string; readonly name?: string }[]
    readonly drift: readonly RecordDrift[]
  },
  Error
> =>
  Effect.map(scheduleSnapshot(db, scope, kitId), snapshot => ({
    records: snapshot.owned.map(record => ({
      key: record.key,
      id: record.id,
      ...(record.deployed.name === undefined ? undefined : { name: record.deployed.name })
    })),
    drift: snapshot.owned.flatMap(record => recordDrift('schedule', record))
  }))

const latestOf = (tx: Transaction, scheduleId: string) =>
  Effect.map(
    tx
      .select()
      .from(scheduleVersions)
      .where(and(eq(scheduleVersions.scheduleId, scheduleId), ne(scheduleVersions.status, 'draft')))
      .orderBy(asc(scheduleVersions.version)),
    rows => rows.at(-1)
  )

const archive = (tx: Transaction, scheduleId: string, actor: Actor) =>
  Effect.gen(function* () {
    const latest = yield* latestOf(tx, scheduleId)

    if (latest === undefined || latest.loopId === null || latest.teamId === null) return

    yield* publishScheduleVersion(tx, {
      scheduleId,
      ...(latest.name === null ? undefined : { name: latest.name }),
      workspaceId: latest.workspaceId,
      teamId: latest.teamId,
      loopId: latest.loopId,
      timezone: latest.timezone,
      rule: latest.ruleJson,
      misfirePolicy: latest.misfirePolicy,
      overlapPolicy: latest.overlapPolicy,
      maxCatchUp: latest.maxCatchUp,
      misfireGraceSeconds: latest.misfireGraceSeconds,
      ...(latest.inputSchemaJson === null ? undefined : { inputSchemaRef: latest.inputSchemaJson }),
      ...(latest.inputJson === null ? undefined : { input: latest.inputJson }),
      status: 'archived',
      actor
    })
  })

/**
 * Publishes each declared Schedule through the store's publish command, which resets drift and changes nothing that
 * already matches, takes over adopted ones, and archives the Schedules the Kit no longer declares.
 */
export const applySchedules = (
  tx: Transaction,
  input: {
    readonly kitId: string
    readonly workspaceId: string
    readonly scope: KitPlanScope
    readonly next: KitDeclarations
    readonly owned: readonly { readonly key: string; readonly id: string }[]
    readonly adopted: readonly { readonly key: string; readonly id: string }[]
    readonly removed: readonly string[]
    readonly actor: Actor
  }
) =>
  Effect.gen(function* () {
    const existing = new Map([...input.owned, ...input.adopted].map(record => [record.key, record.id]))

    for (const [key, declaration] of Object.entries(input.next.schedules ?? {})) {
      const placed = scheduleTeam(declaration, input.scope)

      if (!('teamId' in placed)) continue
      const record = scheduleRecord(declaration, placed.teamId)
      const scheduleId = existing.get(key) ?? createId()
      const latest = existing.has(key) ? yield* latestOf(tx, scheduleId) : undefined

      yield* publishScheduleVersion(tx, {
        scheduleId,
        name: declaration.name,
        workspaceId: input.workspaceId,
        teamId: placed.teamId,
        loopId: record.loop,
        timezone: record.timezone,
        rule: record.rule,
        misfirePolicy: record.misfire,
        overlapPolicy: record.overlap,
        maxCatchUp: latest?.maxCatchUp ?? declaredMaxCatchUp,
        ...(latest === undefined ? undefined : { misfireGraceSeconds: latest.misfireGraceSeconds }),
        // SAFETY: the declaration's input was decoded as a JSON object.
        input: record.input as Exclude<ScheduleVersion['input'], undefined>,
        actor: input.actor
      })

      yield* tx
        .insert(kitRecords)
        .values({
          kitId: input.kitId,
          kind: 'schedule',
          key,
          recordId: scheduleId,
          deployedJson: record
        })
        .onConflictDoUpdate({
          target: [kitRecords.kitId, kitRecords.kind, kitRecords.key],
          set: { recordId: scheduleId, deployedJson: record }
        })
    }

    for (const key of input.removed) {
      const scheduleId = existing.get(key)

      if (scheduleId === undefined) continue
      yield* archive(tx, scheduleId, input.actor)
      yield* tx
        .delete(kitRecords)
        .where(and(eq(kitRecords.kitId, input.kitId), eq(kitRecords.kind, 'schedule'), eq(kitRecords.key, key)))
    }
  })

/** Archives every Schedule a Kit owns, before the Kit itself is removed. */
export const archiveOwnedSchedules = (tx: Transaction, kitId: string, actor: Actor) =>
  Effect.gen(function* () {
    const owned = yield* tx
      .select({ recordId: kitRecords.recordId })
      .from(kitRecords)
      .where(and(eq(kitRecords.kitId, kitId), eq(kitRecords.kind, 'schedule')))

    for (const record of owned) yield* archive(tx, record.recordId, actor)
  })
