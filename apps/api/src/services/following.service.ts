import { decodeJsonStringSync } from '@kitman/core/json'
import { currentDate } from '@kitman/core/time'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  createId,
  LiveEventTypes,
  type Follow,
  type FollowCreate,
  type FollowList,
  type FollowListQuery,
  type FollowTarget,
  type LiveEvent
} from '@kitman/core'
import { tasks, workFollows } from '@kitman/db'
import { cursorInstantOf, isCursorInstant } from '@kitman/db/cursor-instant'
import { and, asc, eq, getTableColumns, inArray, ne, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, NotFoundError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import { liveEvent } from './live-event-builder'
import { LiveEventService } from './live-event.service'
import { recordAuditEvent } from './audit.service'
import { WorkspaceAccessService } from './workspace-access.service'

type FollowRow = typeof workFollows.$inferSelect

type FollowCursorScope = {
  readonly workspaceId: string
  readonly actorType: ActorContext['actorType']
  readonly actorId: string
}

type FollowCursor = FollowCursorScope & {
  readonly createdAt: string
  readonly id: string
}

// Version 2 carries created_at to the microsecond, as defaultNow() writes it: version 1's milliseconds returned the
// page's last Follow again, and every one after it at that instant.
function encodeFollowCursor(row: { readonly cursorAt: string; readonly id: string }, scope: FollowCursorScope) {
  return Buffer.from(
    JSON.stringify([2, scope.workspaceId, scope.actorType, scope.actorId, row.cursorAt, row.id]),
    'utf8'
  ).toString('base64url')
}

function decodeFollowCursor(cursor: string, expected: FollowCursorScope): FollowCursor {
  try {
    if (cursor.length === 0 || cursor.length > 512) throw new Error('invalid cursor')
    const payload = decodeJsonStringSync(Buffer.from(cursor, 'base64url').toString('utf8'))

    if (!Array.isArray(payload) || payload.length !== 6) throw new Error('invalid cursor')
    const [version, workspaceId, actorType, actorId, createdAt, id] = payload

    if (
      version !== 2 ||
      workspaceId !== expected.workspaceId ||
      actorType !== expected.actorType ||
      actorId !== expected.actorId ||
      !RuntimeType.isString(createdAt) ||
      !isCursorInstant(createdAt) ||
      !RuntimeType.isString(id) ||
      id.length === 0
    )
      throw new Error('invalid cursor')

    return { workspaceId, actorType, actorId, createdAt, id }
  } catch {
    throw new BadRequestError('The Follow-list continuation cursor is invalid for this workspace and actor.')
  }
}

type AuthorizedFollowTarget = {
  readonly targetTeamId?: string
}

/** A person's Follows, oldest first, from a cursor that carries created_at to the microsecond. */
export const listFollowRows = (
  db: DbValue,
  scope: FollowCursorScope,
  options: { readonly limit: number; readonly cursor?: string | undefined }
) =>
  Effect.gen(function* () {
    const after = options.cursor === undefined ? undefined : decodeFollowCursor(options.cursor, scope)

    const rows = yield* db
      .select({ ...getTableColumns(workFollows), cursorAt: cursorInstantOf(workFollows.createdAt) })
      .from(workFollows)
      .where(
        and(
          eq(workFollows.workspaceId, scope.workspaceId),
          eq(workFollows.actorType, scope.actorType),
          eq(workFollows.actorId, scope.actorId),
          ne(workFollows.preset, 'unsubscribed'),
          after === undefined
            ? undefined
            : sql`(${workFollows.createdAt}, ${workFollows.id}) > (${after.createdAt}::timestamp, ${after.id})`
        )
      )
      .orderBy(asc(workFollows.createdAt), asc(workFollows.id))
      .limit(options.limit + 1)

    const pageRows = rows.slice(0, options.limit)
    const lastRow = pageRows.at(-1)
    const followRows: readonly FollowRow[] = pageRows

    return {
      rows: followRows,
      nextCursor: rows.length > options.limit && lastRow !== undefined ? encodeFollowCursor(lastRow, scope) : undefined
    }
  })

export interface FollowingServiceValue {
  readonly follow: (actor: ActorContext, workspaceId: string, input: FollowCreate) => Effect.Effect<Follow, Error>
  readonly list: (
    actor: ActorContext,
    workspaceId: string,
    options?: FollowListQuery
  ) => Effect.Effect<FollowList, Error>
  readonly unfollow: (
    actor: ActorContext,
    workspaceId: string,
    followId: string
  ) => Effect.Effect<{ deleted: true }, Error>
}

export class FollowingService extends Context.Service<FollowingService, FollowingServiceValue>()('FollowingService') {}

function targetKey(target: FollowTarget) {
  return `task:${encodeURIComponent(target.taskId)}`
}

type FollowingRow = FollowRow & { readonly preset: Follow['preset'] }

function toFollowValue(row: FollowingRow): Follow {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    target: row.targetJson,
    preset: row.preset,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function hideForbiddenTarget<R>(effect: Effect.Effect<R, Error>) {
  return effect.pipe(
    Effect.catchIf(
      error => error instanceof ForbiddenError,
      () => Effect.fail(new NotFoundError('Follow target not found'))
    )
  )
}

const MaxFollowPageLimit = 100

export const FollowingServiceLive = Layer.effect(
  FollowingService,
  Effect.gen(function* () {
    const db = yield* Db
    const workspaceAccess = yield* WorkspaceAccessService
    const liveEventService = yield* Effect.serviceOption(LiveEventService)

    const authorizeTarget = (actor: ActorContext, workspaceId: string, target: FollowTarget) =>
      hideForbiddenTarget(
        Effect.gen(function* () {
          yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

          const [task] = yield* db
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, target.taskId), eq(tasks.workspaceId, workspaceId)))
            .limit(1)

          if (task === undefined) return yield* new NotFoundError('Follow target not found')

          return (task.teamId === null ? {} : { targetTeamId: task.teamId }) satisfies AuthorizedFollowTarget
        })
      )

    const authorizeFollowRows = (actor: ActorContext, workspaceId: string, rows: readonly FollowRow[]) =>
      Effect.gen(function* () {
        yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)
        const taskIds = [...new Set(rows.map(row => row.targetJson.taskId))]

        const taskRows =
          taskIds.length === 0
            ? []
            : yield* db
                .select()
                .from(tasks)
                .where(and(eq(tasks.workspaceId, workspaceId), inArray(tasks.id, taskIds)))

        const tasksById = new Map(taskRows.map(row => [row.id, row]))
        const authorized = new Map<string, AuthorizedFollowTarget>()

        for (const row of rows) {
          const task = tasksById.get(row.targetJson.taskId)

          if (task !== undefined) authorized.set(row.id, task.teamId === null ? {} : { targetTeamId: task.teamId })
        }

        return authorized
      })

    const follow = (actor: ActorContext, workspaceId: string, input: FollowCreate) =>
      Effect.gen(function* () {
        const authorizedTarget = yield* authorizeTarget(actor, workspaceId, input.target)
        const key = targetKey(input.target)
        const preset = input.preset ?? 'attention'
        const now = yield* currentDate

        return yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* tx.execute(
              sql`select pg_advisory_xact_lock(hashtextextended(${`work_follow:${workspaceId}:${actor.actorType}:${actor.actorId}:${key}`}, 0))`
            )

            const [existing] = yield* tx
              .select()
              .from(workFollows)
              .where(
                and(
                  eq(workFollows.workspaceId, workspaceId),
                  eq(workFollows.actorType, actor.actorType),
                  eq(workFollows.actorId, actor.actorId),
                  eq(workFollows.targetKey, key)
                )
              )
              .limit(1)
              .for('update')

            if (existing !== undefined) {
              if (existing.preset === preset) return toFollowValue({ ...existing, preset })

              const [updated] = yield* tx
                .update(workFollows)
                .set({ preset, updatedAt: now })
                .where(eq(workFollows.id, existing.id))
                .returning()

              if (updated === undefined) return yield* Effect.die(new Error('Follow update did not return a row'))
              yield* recordAuditEvent(tx, {
                actor,
                workspaceId,
                action: 'follow_updated',
                entityType: 'follow',
                entityId: updated.id,
                metadata: {
                  targetKind: updated.targetKind,
                  targetKey: updated.targetKey,
                  previousPreset: existing.preset,
                  preset
                }
              })

              return toFollowValue({ ...updated, preset })
            }

            const [created] = yield* tx
              .insert(workFollows)
              .values({
                id: createId(),
                workspaceId,
                actorType: actor.actorType,
                actorId: actor.actorId,
                targetKind: input.target.kind,
                targetKey: key,
                targetTeamId: authorizedTarget.targetTeamId ?? null,
                targetJson: input.target,
                preset,
                createdAt: now,
                updatedAt: now
              })
              .returning()

            if (created === undefined) return yield* Effect.die(new Error('Follow insert did not return a row'))
            yield* recordAuditEvent(tx, {
              actor,
              workspaceId,
              action: 'follow_created',
              entityType: 'follow',
              entityId: created.id,
              metadata: { targetKind: created.targetKind, targetKey: created.targetKey, preset }
            })

            return toFollowValue({ ...created, preset })
          })
        )
      })

    const list = (actor: ActorContext, workspaceId: string, options: FollowListQuery = {}) =>
      Effect.gen(function* () {
        const limit = Math.min(Math.max(options.limit ?? MaxFollowPageLimit, 1), MaxFollowPageLimit)

        const { rows: pageRows, nextCursor } = yield* listFollowRows(
          db,
          { workspaceId, actorType: actor.actorType, actorId: actor.actorId },
          { limit, cursor: options.cursor }
        )

        const authorizedRows = yield* authorizeFollowRows(actor, workspaceId, pageRows)

        const pageInfo =
          nextCursor === undefined
            ? { limit, hasNextPage: false as const }
            : { limit, hasNextPage: true as const, nextCursor }

        return {
          items: pageRows
            .filter((row): row is FollowingRow => authorizedRows.has(row.id) && row.preset !== 'unsubscribed')
            .map(toFollowValue),
          pageInfo
        } satisfies FollowList
      })

    const unfollow = (actor: ActorContext, workspaceId: string, followId: string) =>
      Effect.gen(function* () {
        yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)
        const now = yield* currentDate

        const mutate = (
          database: Pick<DbValue, 'delete' | 'update' | 'insert'>,
          append?: (event: LiveEvent) => Effect.Effect<unknown, Error>
        ) =>
          Effect.gen(function* () {
            const [deleted] = yield* database
              .delete(workFollows)
              .where(
                and(
                  eq(workFollows.id, followId),
                  eq(workFollows.workspaceId, workspaceId),
                  eq(workFollows.actorType, actor.actorType),
                  eq(workFollows.actorId, actor.actorId)
                )
              )
              .returning()

            if (deleted === undefined) return { deleted: true as const }
            yield* recordAuditEvent(database, {
              actor,
              workspaceId,
              action: 'follow_deleted',
              entityType: 'follow',
              entityId: deleted.id,
              metadata: { targetKind: deleted.targetKind, targetKey: deleted.targetKey, preset: deleted.preset }
            })

            if (append !== undefined)
              yield* append(
                liveEvent({
                  type: LiveEventTypes.SelectorChanged,
                  actor,
                  workspaceId,
                  time: now,
                  data: {
                    kind: 'selector',
                    operation: 'changed',
                    workspaceId,
                    selectorKind: 'workspace',
                    authorized: true,
                    reason: 'Following changed.'
                  }
                })
              )

            return { deleted: true as const }
          })

        return yield* Option.isSome(liveEventService)
          ? liveEventService.value.withTransaction(({ db: database, append }) => mutate(database, append))
          : db.transaction(database => mutate(database))
      })

    return FollowingService.of({ follow, list, unfollow })
  })
)
