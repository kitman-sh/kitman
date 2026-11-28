import * as RuntimeType from '@kitman/core/runtime-type'
import {
  ScopeDirectoryIncludedMaximum,
  ScopeDirectoryIdMaximum,
  ScopeDirectoryPageSize,
  ScopeDirectoryPageSizeMaximum,
  type TeamSelectorPage,
  type WorkspaceSelectorPage
} from '@kitman/core'
import { members, organizations, teams } from '@kitman/db'
import { and, asc, eq, gt, inArray } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError } from '../http-error'
import { AppConfig } from '../infra/config'
import { Db } from '../infra/db'
import { teamSelectorPage } from './team-context.service'
import {
  decodeScopeDirectoryCursor,
  encodeScopeDirectoryCursor,
  scopeDirectoryAuthorizationDigest
} from './scope-directory-cursor'

function toError<ErrorType>(error: ErrorType) {
  return error instanceof Error ? error : new Error(String(error))
}

type ScopeDirectoryPageInput = {
  readonly limit?: number
  readonly cursor?: string
  readonly includeIds?: readonly string[]
}

interface ScopeDirectoryServiceValue {
  readonly listWorkspaces: (
    actor: ActorContext,
    input?: ScopeDirectoryPageInput
  ) => Effect.Effect<WorkspaceSelectorPage, Error>
  readonly listTeams: (
    actor: ActorContext,
    workspaceId: string,
    input?: ScopeDirectoryPageInput
  ) => Effect.Effect<TeamSelectorPage, Error>
}

export class ScopeDirectoryService extends Context.Service<ScopeDirectoryService, ScopeDirectoryServiceValue>()(
  'ScopeDirectoryService'
) {}

function normalizedInput(input: ScopeDirectoryPageInput = {}) {
  if (input.cursor !== undefined && !RuntimeType.isString(input.cursor)) {
    throw new BadRequestError('Invalid scope directory cursor')
  }

  const includeIds = [...new Set(input.includeIds ?? [])]

  const validIncludeIds = includeIds.filter(
    (id): id is string => RuntimeType.isString(id) && id.length >= 1 && id.length <= ScopeDirectoryIdMaximum
  )

  if (validIncludeIds.length !== includeIds.length || validIncludeIds.length > ScopeDirectoryIncludedMaximum) {
    throw new BadRequestError('Invalid included scope directory identifiers')
  }

  return {
    limit: Math.min(ScopeDirectoryPageSizeMaximum, Math.max(1, input.limit ?? ScopeDirectoryPageSize)),
    ...(input.cursor === undefined ? undefined : { cursor: input.cursor }),
    includeIds: validIncludeIds
  }
}

function humanUserId(actor: ActorContext) {
  if (actor.actorType !== 'human') throw new ForbiddenError('Scope directory requires a human session')

  return actor.userId
}

function workspacePage(
  rows: readonly { readonly id: string; readonly name: string }[],
  includedRows: readonly { readonly id: string; readonly name: string }[],
  limit: number,
  encodeCursor: (lastId: string) => string
): WorkspaceSelectorPage {
  const pageRows = rows.slice(0, limit)
  const pageIds = new Set(pageRows.map(row => row.id))
  const lastRow = pageRows.at(-1)

  if (rows.length > limit && lastRow === undefined) throw new Error('Scope directory page is missing its cursor row')

  return {
    items: [...pageRows],
    included: includedRows.filter(row => !pageIds.has(row.id)),
    pageInfo:
      rows.length > limit && lastRow !== undefined
        ? { hasNextPage: true, endCursor: encodeCursor(lastRow.id) }
        : { hasNextPage: false }
  }
}

export const ScopeDirectoryServiceLive = Layer.effect(
  ScopeDirectoryService,
  Effect.gen(function* () {
    const db = yield* Db
    const config = yield* AppConfig
    const secret = Redacted.value(config.betterAuthSecret)

    return {
      listWorkspaces: (actor, rawInput = {}) =>
        Effect.gen(function* () {
          const userId = humanUserId(actor)
          const input = normalizedInput(rawInput)
          const authorizationDigest = scopeDirectoryAuthorizationDigest(`human:${userId}`, secret)

          const cursor =
            input.cursor === undefined
              ? undefined
              : decodeScopeDirectoryCursor(
                  input.cursor,
                  {
                    directory: 'workspaces',
                    authorizationDigest,
                    limit: input.limit
                  },
                  secret
                )

          if (input.cursor !== undefined && cursor === undefined)
            return yield* new BadRequestError('Invalid scope directory cursor')
          const pageWhere = and(eq(members.userId, userId), cursor ? gt(organizations.id, cursor.lastId) : undefined)

          const rows = yield* db
            .select({ id: organizations.id, name: organizations.name })
            .from(members)
            .innerJoin(organizations, eq(organizations.id, members.organizationId))
            .where(pageWhere)
            .orderBy(asc(organizations.id))
            .limit(input.limit + 1)

          const includedRows =
            input.includeIds.length === 0
              ? []
              : yield* db
                  .select({ id: organizations.id, name: organizations.name })
                  .from(members)
                  .innerJoin(organizations, eq(organizations.id, members.organizationId))
                  .where(and(eq(members.userId, userId), inArray(organizations.id, input.includeIds)))
                  .limit(input.includeIds.length)

          return workspacePage(rows, includedRows, input.limit, lastId =>
            encodeScopeDirectoryCursor(
              {
                directory: 'workspaces',
                authorizationDigest,
                limit: input.limit,
                lastId
              },
              secret
            )
          )
        }),
      listTeams: (actor, workspaceId, rawInput = {}) =>
        Effect.gen(function* () {
          const userId = humanUserId(actor)
          const input = normalizedInput(rawInput)
          const authorizationDigest = scopeDirectoryAuthorizationDigest(`human:${userId}`, secret)

          const cursor =
            input.cursor === undefined
              ? undefined
              : decodeScopeDirectoryCursor(
                  input.cursor,
                  {
                    directory: 'teams',
                    workspaceId,
                    authorizationDigest,
                    limit: input.limit
                  },
                  secret
                )

          if (input.cursor !== undefined && cursor === undefined)
            return yield* new BadRequestError('Invalid scope directory cursor')

          if (cursor !== undefined && (cursor.role === undefined || cursor.memberId === undefined))
            return yield* new BadRequestError('Invalid scope directory cursor role')

          const [membership] = yield* db
            .select({ id: members.id, role: members.role })
            .from(members)
            .where(and(eq(members.userId, userId), eq(members.organizationId, workspaceId)))
            .limit(1)

          if (!membership) return yield* new ForbiddenError('Workspace membership required')

          if (cursor !== undefined && (cursor.role !== membership.role || cursor.memberId !== membership.id)) {
            return yield* new BadRequestError('Invalid scope directory cursor role')
          }

          const readRows = (cursor?: string, ids?: readonly string[], limit = input.limit + 1) =>
            db
              .select({ id: teams.id, workspaceId: teams.organizationId, name: teams.name })
              .from(teams)
              .where(
                and(
                  eq(teams.organizationId, workspaceId),
                  cursor ? gt(teams.id, cursor) : undefined,
                  ids && ids.length > 0 ? inArray(teams.id, ids) : undefined
                )
              )
              .orderBy(asc(teams.id))
              .limit(limit)

          return yield* teamSelectorPage(
            {
              readPage: (limit, cursor) => readRows(cursor, undefined, limit).pipe(Effect.mapError(toError)),
              readIncluded: ids => readRows(undefined, ids, ids.length).pipe(Effect.mapError(toError)),
              encodeCursor: lastId =>
                encodeScopeDirectoryCursor(
                  {
                    directory: 'teams',
                    workspaceId,
                    authorizationDigest,
                    role: membership.role,
                    memberId: membership.id,
                    limit: input.limit,
                    lastId
                  },
                  secret
                )
            },
            {
              workspaceId,
              ...input,
              ...(cursor === undefined ? undefined : { cursor: cursor.lastId })
            }
          )
        })
    }
  })
)
