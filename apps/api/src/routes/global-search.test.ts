import type { GlobalSearchPage, TeamReference } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { GlobalSearchService } from '../services/global-search.service'
import { TeamService } from '../services/team-context.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { ForbiddenError } from '../http-error'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const team: TeamReference = { id: 'team-1', workspaceId: 'workspace-1', name: 'Team One', key: 'ONE' }

function testApp(input: {
  readonly role?: string
  readonly member?: boolean
  readonly search: (request: {
    readonly workspaceId: string
    readonly teamId: string
    readonly query: string
    readonly limit?: number
    readonly cursor?: string
    readonly includeRunners: boolean
  }) => Effect.Effect<GlobalSearchPage, Error>
}) {
  const context = Context.empty().pipe(
    Context.add(
      TeamService,
      TeamService.of({
        listDirectory: () => Effect.succeed([team]),
        get: () => Effect.succeed(team)
      })
    ),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () =>
          input.member === false
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.succeed({ workspaceRole: input.role ?? 'member' })
      })
    ),
    Context.add(GlobalSearchService, GlobalSearchService.of({ search: input.search }))
  )

  return createApp({
    context,
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user-1' }, session: { activeOrganizationId: 'workspace-1' } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

describe('Global Search route', () => {
  it.effect('authorizes team scope and forwards the actual bounded query', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []

      const app = yield* testApp({
        role: 'admin',
        search: request =>
          Effect.sync(() => {
            calls.push(request)

            return {
              scope: { workspaceId: request.workspaceId, teamId: request.teamId },
              query: request.query,
              items: [],
              pageInfo: { limit: request.limit ?? 24, hasNextPage: false },
              completeness: 'complete'
            }
          })
      })

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/teams/team-1/global-search?query=release%20task&limit=12'))
      )

      expect(response.status).toBe(200)
      expect(calls).toEqual([
        {
          workspaceId: 'workspace-1',
          teamId: 'team-1',
          query: 'release task',
          limit: 12,
          includeRunners: true
        }
      ])
    })
  )

  it.effect("rejects actors outside the Team's Workspace before searching", () =>
    Effect.gen(function* () {
      let searched = false

      const app = yield* testApp({
        member: false,
        // SAFETY: test double; only the members this test exercises are provided.
        search: () => Effect.sync(() => ((searched = true), undefined as never))
      })

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/teams/team-1/global-search?query=private'))
      )

      expect(response.status).toBe(403)
      expect(searched).toBe(false)
    })
  )
})
