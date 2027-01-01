import {
  changeRequests,
  changeRequestTasks,
  events,
  missionDeliveryGrantActs,
  missionDeliveryGrants,
  missions,
  releaseCommits,
  releases,
  repoBindings,
  runs,
  tasks,
  teamDeliverySettings,
  workspaceReleaseSettings
} from '@kitman/db'
import { isUtcCursorInstant, utcCursorInstantOf } from '@kitman/db/cursor-instant'
import { and, desc, eq, inArray, isNull, notExists, notInArray, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { currentDate } from '../application/clock'
import type { MissionRepository } from '../application'
import { MissionDeliveryGrant, MissionDeliveryGrantAct, MissionId, UserId } from '../domain'
import { TasksDb } from './db'

const ActCursor = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]))

const encodeActCursor = (actedAt: string, id: string) =>
  Buffer.from(JSON.stringify([actedAt, id])).toString('base64url')

const decodeActCursor = (cursor: string) =>
  Schema.decodeOption(ActCursor)(Buffer.from(cursor, 'base64url').toString()).pipe(
    Option.filter(([actedAt]) => isUtcCursorInstant(actedAt))
  )

const grantFromRow = (row: typeof missionDeliveryGrants.$inferSelect) =>
  new MissionDeliveryGrant({
    id: row.id,
    projectId: MissionId.make(row.missionId),
    ceiling: row.ceiling,
    deployTargets: row.deployTargetsJson,
    grantedBy: UserId.make(row.grantedByUserId),
    grantedAt: row.grantedAt,
    ...(row.expiresAt === null ? undefined : { expiresAt: row.expiresAt })
  })

const actFromRow = (row: typeof missionDeliveryGrantActs.$inferSelect, grantedBy: string | null) =>
  new MissionDeliveryGrantAct({
    id: row.id,
    projectId: MissionId.make(row.missionId),
    ...(row.grantId === null ? undefined : { grantId: row.grantId }),
    ...(grantedBy === null ? undefined : { grantedBy: UserId.make(grantedBy) }),
    ...(row.runId === null ? undefined : { runId: row.runId }),
    stepKey: row.stepKey,
    act: row.act,
    outcome: row.outcome,
    ...(row.repoBindingId === null ? undefined : { repoBindingId: row.repoBindingId }),
    ...(row.changeRequestId === null ? undefined : { changeRequestId: row.changeRequestId }),
    ...(row.tag === null ? undefined : { tag: row.tag }),
    ...(row.deployTarget === null ? undefined : { deployTarget: row.deployTarget }),
    ...(row.revision === null ? undefined : { revision: row.revision }),
    ...(row.detail === null ? undefined : { detail: row.detail }),
    actedAt: row.actedAt,
    updatedAt: row.updatedAt
  })

export const makeDeliveryGrants = Effect.gen(function* () {
  const db = yield* TasksDb

  const revokeWhere = (where: SQL, revoked: { readonly by?: UserId; readonly reason: string; readonly at: Date }) =>
    db
      .update(missionDeliveryGrants)
      .set({ revokedAt: revoked.at, revokedByUserId: revoked.by ?? null, revokedReason: revoked.reason })
      .where(and(where, isNull(missionDeliveryGrants.revokedAt)))
      .returning({ id: missionDeliveryGrants.id })
      .pipe(
        Effect.map(rows => rows.length > 0),
        Effect.orDie
      )

  return {
    unrevokedDeliveryGrant: projectId =>
      db
        .select()
        .from(missionDeliveryGrants)
        .where(and(eq(missionDeliveryGrants.missionId, projectId), isNull(missionDeliveryGrants.revokedAt)))
        .pipe(
          Effect.map(([row]) => Option.map(Option.fromUndefinedOr(row), grantFromRow)),
          Effect.orDie
        ),
    hasPendingCompletingRelease: projectId =>
      Effect.gen(function* () {
        const now = yield* currentDate

        const [grant] = yield* db
          .select({ id: missionDeliveryGrants.id, workspaceId: missionDeliveryGrants.workspaceId })
          .from(missionDeliveryGrants)
          .where(
            and(
              eq(missionDeliveryGrants.missionId, projectId),
              isNull(missionDeliveryGrants.revokedAt),
              sql`(${missionDeliveryGrants.expiresAt} IS NULL OR ${missionDeliveryGrants.expiresAt} > ${now.toISOString()}::timestamptz)`,
              inArray(missionDeliveryGrants.ceiling, ['tag', 'deploy'])
            )
          )
          .limit(1)

        if (grant === undefined) return false

        const [pendingRun] = yield* db
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.workspaceId, grant.workspaceId),
              eq(runs.loopId, 'release'),
              eq(runs.purpose, 'pm:release'),
              notInArray(runs.status, ['completed', 'failed', 'canceled', 'expired']),
              sql`(
                ${runs.contextJson}->'mission'->>'id' = ${projectId}
                OR EXISTS (
                  SELECT 1 FROM ${tasks}
                  WHERE ${tasks.id} = ${runs.taskId} AND ${tasks.missionId} = ${projectId}
                )
              )`
            )
          )
          .limit(1)

        if (pendingRun !== undefined) return true

        // Only keep the grant open for an unreleased merge when an active pm-mission exists to drain it.
        const [activePm] = yield* db
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.workspaceId, grant.workspaceId),
              eq(runs.loopId, 'pm-mission'),
              notInArray(runs.status, ['completed', 'failed', 'canceled', 'expired']),
              sql`(
                ${runs.contextJson}->'mission'->>'id' = ${projectId}
                OR EXISTS (
                  SELECT 1 FROM ${missions}
                  WHERE ${missions.id} = ${projectId} AND ${missions.pmChildRunId} = ${runs.id}
                )
              )`
            )
          )
          .limit(1)

        if (activePm === undefined) return false

        const [unreleasedMerge] = yield* db
          .select({ id: changeRequests.id })
          .from(changeRequests)
          .innerJoin(changeRequestTasks, eq(changeRequestTasks.changeRequestId, changeRequests.id))
          .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
          .innerJoin(repoBindings, eq(repoBindings.id, changeRequests.repoBindingId))
          .innerJoin(missions, eq(missions.id, tasks.missionId))
          .leftJoin(
            teamDeliverySettings,
            and(
              eq(teamDeliverySettings.workspaceId, missions.workspaceId),
              eq(teamDeliverySettings.teamId, sql`COALESCE(${changeRequests.teamId}, ${tasks.teamId})`)
            )
          )
          .leftJoin(workspaceReleaseSettings, eq(workspaceReleaseSettings.workspaceId, missions.workspaceId))
          .where(
            and(
              eq(changeRequests.workspaceId, grant.workspaceId),
              eq(tasks.missionId, projectId),
              isNull(changeRequestTasks.unlinkedAt),
              eq(changeRequests.status, 'merged'),
              isNull(changeRequests.revertedAt),
              sql`${changeRequests.mergeRevision} IS NOT NULL AND ${changeRequests.mergeRevision} <> ''`,
              eq(changeRequests.targetBranch, repoBindings.defaultTargetBranch),
              sql`COALESCE(${missions.releaseTrigger}, ${teamDeliverySettings.releaseTrigger}, ${workspaceReleaseSettings.releaseTrigger}) = 'manual'`,
              notExists(
                db
                  .select({ id: releases.id })
                  .from(releases)
                  .innerJoin(releaseCommits, eq(releaseCommits.releaseId, releases.id))
                  .where(
                    and(
                      eq(releases.repoBindingId, changeRequests.repoBindingId),
                      eq(releases.prerelease, false),
                      sql`lower(${releaseCommits.revision}) = lower(${changeRequests.mergeRevision})`
                    )
                  )
              )
            )
          )
          .limit(1)

        if (unreleasedMerge !== undefined) return true

        const [unreleasedEvent] = yield* db
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.workspaceId, grant.workspaceId),
              eq(events.eventType, 'mission.land_merged'),
              eq(events.sourceKind, 'domain'),
              sql`${events.correlationJson}->>'missionId' = ${projectId}`,
              sql`${events.payloadJson}->>'releaseTrigger' = 'manual'`,
              sql`COALESCE(${events.payloadJson}->>'alreadyReleased', 'false') = 'false'`,
              sql`COALESCE(${events.payloadJson}->>'repoBindingId', '') <> ''`,
              sql`COALESCE(${events.payloadJson}->>'revision', '') <> ''`,
              sql`NOT EXISTS (
                SELECT 1 FROM ${releases}
                INNER JOIN ${releaseCommits} ON ${releaseCommits.releaseId} = ${releases.id}
                WHERE ${releases.repoBindingId} = ${events.payloadJson}->>'repoBindingId'
                  AND ${releases.prerelease} = false
                  AND lower(${releaseCommits.revision}) = lower(${events.payloadJson}->>'revision')
              )`
            )
          )
          .limit(1)

        return unreleasedEvent !== undefined
      }).pipe(Effect.orDie),
    insertDeliveryGrant: (workspaceId, grant) =>
      db
        .insert(missionDeliveryGrants)
        .values({
          id: grant.id,
          workspaceId,
          missionId: grant.projectId,
          ceiling: grant.ceiling,
          deployTargetsJson: grant.deployTargets,
          grantedByUserId: grant.grantedBy,
          grantedAt: grant.grantedAt,
          expiresAt: grant.expiresAt ?? null
        })
        .pipe(Effect.asVoid, Effect.orDie),
    revokeDeliveryGrant: (projectId, revoked) => revokeWhere(eq(missionDeliveryGrants.missionId, projectId), revoked),
    revokeDeliveryGrantsLedBy: (leadId, workspaceId, revoked) =>
      Effect.asVoid(
        revokeWhere(
          inArray(
            missionDeliveryGrants.missionId,
            db
              .select({ id: missions.id })
              .from(missions)
              .where(
                and(
                  eq(missions.leadId, leadId),
                  workspaceId === undefined ? undefined : eq(missions.workspaceId, workspaceId)
                )
              )
          ),
          revoked
        )
      ),
    deliveryGrantActs: (projectId, { limit, cursor }) =>
      Effect.gen(function* () {
        const after = Option.flatMap(Option.fromUndefinedOr(cursor), decodeActCursor)

        const rows = yield* db
          .select({
            act: missionDeliveryGrantActs,
            grantedBy: missionDeliveryGrants.grantedByUserId,
            cursorAt: utcCursorInstantOf(missionDeliveryGrantActs.actedAt)
          })
          .from(missionDeliveryGrantActs)
          .leftJoin(missionDeliveryGrants, eq(missionDeliveryGrants.id, missionDeliveryGrantActs.grantId))
          .where(
            and(
              eq(missionDeliveryGrantActs.missionId, projectId),
              Option.isSome(after)
                ? sql`(${missionDeliveryGrantActs.actedAt}, ${missionDeliveryGrantActs.id}) < (${after.value[0]}::timestamptz, ${after.value[1]})`
                : undefined
            )
          )
          .orderBy(desc(missionDeliveryGrantActs.actedAt), desc(missionDeliveryGrantActs.id))
          .limit(limit + 1)

        const page = rows.slice(0, limit)
        const last = page.at(-1)

        return {
          items: page.map(row => actFromRow(row.act, row.grantedBy)),
          ...(rows.length > limit && last !== undefined
            ? { nextCursor: encodeActCursor(last.cursorAt, last.act.id) }
            : undefined)
        }
      }).pipe(Effect.orDie)
  } satisfies Partial<typeof MissionRepository.Service>
})
