import { currentDate } from '@kitman/core/time'
import {
  createId,
  scheduleDefinitionDigest,
  type ActorType,
  type ScheduleVersion,
  type ScheduleRule,
  type ScheduleMisfirePolicy,
  type ScheduleOverlapPolicy
} from '@kitman/core'
import { scheduleVersions, visionMeasures } from '@kitman/db'
import { and, desc, eq, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { ApplicationError } from './errors'
import { KitmanDb } from './db'
import { kitOwners } from './kit-owners'
import type { Transaction } from './program-journal'

export type PublishScheduleVersionInput = {
  readonly scheduleId: string
  readonly name?: string
  readonly workspaceId: string
  /** The Team its Runs work in; none for a Loop that works on no repository. */
  readonly teamId?: string
  /** Stable target for every new immutable schedule version. */
  readonly loopId: string
  readonly timezone: string
  readonly rule: ScheduleRule
  readonly misfirePolicy: ScheduleMisfirePolicy
  readonly overlapPolicy: ScheduleOverlapPolicy
  readonly maxCatchUp: number
  readonly misfireGraceSeconds?: number
  readonly inputSchemaRef?: NonNullable<ScheduleVersion['inputSchemaRef']>
  readonly input?: Exclude<ScheduleVersion['input'], undefined>
  readonly actor: { readonly actorType: ActorType; readonly actorId: string }
  readonly status?: ScheduleVersion['status']
}

type ScheduleVersionStoreValue = {
  /** Creates a new immutable version, or returns the existing identical content version. */
  readonly publish: (input: PublishScheduleVersionInput) => Effect.Effect<ScheduleVersion, Error>
  /** Returns the current version of each Schedule of a Team, or only those bound to `loopId`. */
  readonly listCurrent: (input: {
    readonly workspaceId: string
    readonly teamId: string
    readonly loopId?: string
  }) => Effect.Effect<readonly ScheduleVersion[], Error>
  /** The current version of each live Schedule of a Team, with the Kit that owns it. */
  readonly listTeam: (input: {
    readonly workspaceId: string
    readonly teamId: string
  }) => Effect.Effect<readonly (ScheduleVersion & { readonly kit?: string })[], Error>
}

export class ScheduleVersionStore extends Context.Service<ScheduleVersionStore, ScheduleVersionStoreValue>()(
  'ScheduleVersionStore'
) {}

export function scheduleVersionFromRow(row: typeof scheduleVersions.$inferSelect): ScheduleVersion {
  return {
    contractVersion: 'schedule.v1',
    id: row.id,
    scheduleId: row.scheduleId,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    ...(row.loopId === null ? undefined : { loopId: row.loopId }),
    ...(row.name === null ? undefined : { name: row.name }),
    version: row.version,
    status: row.status,
    timezone: row.timezone,
    rule: row.ruleJson,
    misfirePolicy: row.misfirePolicy,
    overlapPolicy: row.overlapPolicy,
    maxCatchUp: row.maxCatchUp,
    ...(row.misfireGraceSeconds === 0 ? undefined : { misfireGraceSeconds: row.misfireGraceSeconds }),
    ...(row.inputSchemaJson === null ? undefined : { inputSchemaRef: row.inputSchemaJson }),
    ...(row.inputJson === null ? undefined : { input: row.inputJson }),
    createdAt: row.createdAt.toISOString()
  }
}

/** Publishes a Schedule version inside the caller's transaction; an unchanged definition returns the latest. */
export const publishScheduleVersion = (
  tx: Transaction,
  input: Omit<PublishScheduleVersionInput, 'loopId'> & { readonly loopId?: string }
) =>
  Effect.gen(function* () {
    const definitionDigest = scheduleDefinitionDigest(input)

    // There is no mutable schedule row to lock. Serialize publication by the durable schedule identity so
    // concurrent publishers cannot compute the same next version.
    yield* tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${input.scheduleId}, 0))`)

    const [latest] = yield* tx
      .select()
      .from(scheduleVersions)
      .where(eq(scheduleVersions.scheduleId, input.scheduleId))
      .orderBy(desc(scheduleVersions.version))
      .limit(1)

    if (latest !== undefined) {
      if (latest.workspaceId !== input.workspaceId)
        return yield* new ApplicationError('schedule_scope_mismatch', 'Schedule version is outside the workspace')

      // A catalog measure's Schedule is bound to no Loop and only its settings publish it; a legacy unbound one takes a Loop.
      const otherKind =
        input.loopId === undefined
          ? latest.loopId !== null
          : (yield* tx
              .select({ id: visionMeasures.id })
              .from(visionMeasures)
              .where(eq(visionMeasures.recordScheduleId, input.scheduleId))
              .limit(1)).length > 0

      if (otherKind)
        return yield* new ApplicationError('schedule_scope_mismatch', 'Schedule version is bound to another kind')

      if (latest.definitionDigest === definitionDigest && latest.status === (input.status ?? 'published'))
        return scheduleVersionFromRow(latest)
    }

    const now = yield* currentDate

    const [created] = yield* tx
      .insert(scheduleVersions)
      .values({
        id: createId(),
        scheduleId: input.scheduleId,
        workspaceId: input.workspaceId,
        teamId: input.teamId ?? null,
        loopId: input.loopId ?? null,
        name: input.name ?? null,
        version: (latest?.version ?? 0) + 1,
        status: input.status ?? 'published',
        timezone: input.timezone,
        ruleJson: input.rule,
        misfirePolicy: input.misfirePolicy,
        overlapPolicy: input.overlapPolicy,
        maxCatchUp: input.maxCatchUp,
        misfireGraceSeconds: input.misfireGraceSeconds ?? 0,
        inputSchemaJson: input.inputSchemaRef ?? null,
        inputJson: input.input ?? null,
        definitionDigest,
        createdByActorType: input.actor.actorType,
        createdByActorId: input.actor.actorId,
        createdAt: now,
        publishedAt: input.status === 'published' || input.status === undefined ? now : null
      })
      .returning()

    if (created === undefined)
      return yield* new ApplicationError('schedule_write_failed', 'Schedule version was not inserted')

    return scheduleVersionFromRow(created)
  })

export const ScheduleVersionStoreLive = Layer.effect(
  ScheduleVersionStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const publish = (input: PublishScheduleVersionInput) => db.transaction(tx => publishScheduleVersion(tx, input))

    const listCurrent = (input: { readonly workspaceId: string; readonly teamId: string; readonly loopId?: string }) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(scheduleVersions)
          .where(
            and(
              eq(scheduleVersions.workspaceId, input.workspaceId),
              eq(scheduleVersions.teamId, input.teamId),
              input.loopId === undefined ? undefined : eq(scheduleVersions.loopId, input.loopId)
            )
          )
          .orderBy(desc(scheduleVersions.version))

        const current = new Map<string, ScheduleVersion>()

        for (const row of rows)
          if (!current.has(row.scheduleId)) current.set(row.scheduleId, scheduleVersionFromRow(row))

        return [...current.values()]
      })

    const listTeam = (input: { readonly workspaceId: string; readonly teamId: string }) =>
      Effect.gen(function* () {
        const live = (yield* listCurrent(input)).filter(version => version.status !== 'archived')

        const owners = yield* kitOwners(
          db,
          'schedule',
          live.map(version => version.scheduleId)
        )

        return live.map(version => {
          const owner = owners.get(version.scheduleId)

          return owner === undefined ? version : { ...version, kit: owner }
        })
      })

    return ScheduleVersionStore.of({ publish, listCurrent, listTeam })
  })
)
