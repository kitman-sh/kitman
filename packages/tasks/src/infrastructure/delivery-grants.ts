import { missionDeliveryGrantActs, missionDeliveryGrants, missions } from '@kitman/db'
import { isUtcCursorInstant, utcCursorInstantOf } from '@kitman/db/cursor-instant'
import { and, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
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

/** Missions' delivery grants and their acts over the database in context. */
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
