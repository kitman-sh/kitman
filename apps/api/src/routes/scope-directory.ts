import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { decodeJsonStringSync } from '@kitman/core/json'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  TeamSelectorPage,
  ScopeDirectoryId,
  ScopeDirectoryIdMaximum,
  ScopeDirectoryIncludedMaximum,
  ScopeDirectoryPageQuery,
  WorkspaceSelectorPage
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { BadRequestError } from '../http-error'
import { ScopeDirectoryService } from '../services/scope-directory.service'

type ScopeDirectoryRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<ScopeDirectoryService>
}

const parseScopeDirectoryRouteContext = createAuthenticatedRouteContextParser<ScopeDirectoryRouteContext>()

function includeIds(value: string | undefined) {
  if (!value) return []

  try {
    const parsed: unknown = decodeJsonStringSync(value)
    const ids = Array.isArray(parsed) ? [...new Set(parsed)] : undefined

    if (ids === undefined) throw new BadRequestError('Invalid included scope directory identifiers')

    const validIds = ids.filter(
      (id): id is string => RuntimeType.isString(id) && id.length >= 1 && id.length <= ScopeDirectoryIdMaximum
    )

    if (validIds.length !== ids.length || validIds.length > ScopeDirectoryIncludedMaximum)
      throw new BadRequestError('Invalid included scope directory identifiers')

    return validIds
  } catch (error) {
    if (error instanceof BadRequestError) throw error
    throw new BadRequestError('Invalid included scope directory identifiers')
  }
}

export const ScopeDirectoryRoutes = new Elysia({
  prefix: '/scope-directory',
  tags: ['Scope Directory']
})
  .get(
    '/workspaces',
    ({ query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseScopeDirectoryRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ScopeDirectoryService

          return yield* service.listWorkspaces(actor, {
            ...(query.limit === undefined ? undefined : { limit: query.limit }),
            ...(query.cursor === undefined ? undefined : { cursor: query.cursor }),
            includeIds: includeIds(query.includeIds)
          })
        })
      )
    },
    {
      transform: rawQuery,
      query: standard(ScopeDirectoryPageQuery),
      response: { 200: standardResponse(WorkspaceSelectorPage) }
    }
  )
  .get(
    '/workspaces/:workspaceId/teams',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseScopeDirectoryRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* ScopeDirectoryService

          return yield* service.listTeams(actor, params.workspaceId, {
            ...(query.limit === undefined ? undefined : { limit: query.limit }),
            ...(query.cursor === undefined ? undefined : { cursor: query.cursor }),
            includeIds: includeIds(query.includeIds)
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: ScopeDirectoryId })),
      transform: rawQuery,
      query: standard(ScopeDirectoryPageQuery),
      response: { 200: standardResponse(TeamSelectorPage) }
    }
  )
