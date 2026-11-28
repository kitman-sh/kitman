import { encodeJsonStringSync } from '@kitman/core/json'
import type { TeamSelectorPage, WorkspaceSelectorPage } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { ScopeDirectoryService } from '../services/scope-directory.service'

const config: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

function app(input: {
  readonly listWorkspaces?: <ActorType>(
    _actor: ActorType,
    request: {
      readonly limit?: number
      readonly cursor?: string
      readonly includeIds?: readonly string[]
    }
  ) => Effect.Effect<WorkspaceSelectorPage, Error>
  readonly listTeams?: <ActorType>(
    _actor: ActorType,
    workspaceId: string,
    request: {
      readonly limit?: number
      readonly cursor?: string
      readonly includeIds?: readonly string[]
    }
  ) => Effect.Effect<TeamSelectorPage, Error>
}) {
  return createApp({
    context: Context.make(
      ScopeDirectoryService,
      ScopeDirectoryService.of({
        listWorkspaces: (actor, request = {}) =>
          input.listWorkspaces?.(actor, request) ??
          Effect.succeed({
            items: [],
            included: [],
            pageInfo: { hasNextPage: false }
          }),
        listTeams: (_actor, workspaceId, page = {}) =>
          input.listTeams?.(_actor, workspaceId, page) ??
          Effect.succeed({
            items: [],
            included: [],
            pageInfo: { hasNextPage: false }
          })
      })
    ),
    config,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () =>
          Promise.resolve({
            user: { id: 'user-1' },
            session: { activeOrganizationId: 'workspace-1' }
          }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })
}

describe('scope directory routes', () => {
  it.effect('forwards bounded team pagination and candidate validation IDs', () =>
    Effect.gen(function* () {
      const requests: unknown[] = []

      const server = yield* app({
        listTeams: (_actor, workspaceId, request) => {
          requests.push({ workspaceId, ...request })

          return Effect.succeed({
            items: [
              {
                id: 'team-0051',
                workspaceId,
                name: 'Team 51'
              }
            ],
            included: [
              {
                id: 'team,1001',
                workspaceId,
                name: 'Team 1001'
              }
            ],
            pageInfo: { hasNextPage: false }
          })
        }
      })

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request(
            `http://localhost/v1/scope-directory/workspaces/workspace-1/teams?limit=50&cursor=team-0050&includeIds=${encodeURIComponent(encodeJsonStringSync(['team,1001']))}`
          )
        )
      )

      expect(response.status).toBe(200)
      expect(requests).toEqual([
        {
          workspaceId: 'workspace-1',
          limit: 50,
          cursor: 'team-0050',
          includeIds: ['team,1001']
        }
      ])
    })
  )

  it.effect('rejects include lists beyond the public bound', () =>
    Effect.gen(function* () {
      const server = yield* app({})
      const includeIds = Array.from({ length: 9 }, (_, index) => `team-${index}`)

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request(
            `http://localhost/v1/scope-directory/workspaces/workspace-1/teams?includeIds=${encodeURIComponent(encodeJsonStringSync(includeIds))}`
          )
        )
      )

      expect(response.status).toBe(400)
    })
  )

  it.effect('deduplicates include lists before bound checks', () =>
    Effect.gen(function* () {
      const requests: unknown[] = []

      const server = yield* app({
        listTeams: (_actor, workspaceId, request) => {
          requests.push({ workspaceId, ...request })

          return Effect.succeed({
            items: [],
            included: [],
            pageInfo: { hasNextPage: false }
          })
        }
      })

      const includeIds = ['team-1', 'team-2', 'team-1', 'team-1', 'team-2']

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request(
            `http://localhost/v1/scope-directory/workspaces/workspace-1/teams?includeIds=${encodeURIComponent(encodeJsonStringSync(includeIds))}`
          )
        )
      )

      expect(response.status).toBe(200)
      expect(requests).toEqual([
        {
          workspaceId: 'workspace-1',
          includeIds: ['team-1', 'team-2']
        }
      ])
    })
  )

  it.effect('rejects include lists containing non-string values', () =>
    Effect.gen(function* () {
      const server = yield* app({})
      const includeIds = ['team-1', 123, null]

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request(
            `http://localhost/v1/scope-directory/workspaces/workspace-1/teams?includeIds=${encodeURIComponent(encodeJsonStringSync(includeIds))}`
          )
        )
      )

      expect(response.status).toBe(400)
    })
  )

  it.effect('rejects malformed includeId payloads', () =>
    Effect.gen(function* () {
      const server = yield* app({})

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request('http://localhost/v1/scope-directory/workspaces/workspace-1/teams?includeIds=%7B%22a%22%3A1%7D')
        )
      )

      expect(response.status).toBe(400)
    })
  )

  it.effect('rejects team includeIds that exceed id length bound', () =>
    Effect.gen(function* () {
      const requests: unknown[] = []

      const server = yield* app({
        listTeams: () => {
          requests.push('read')

          return Effect.succeed({
            items: [],
            included: [],
            pageInfo: { hasNextPage: false }
          })
        }
      })

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request(
            `http://localhost/v1/scope-directory/workspaces/workspace-1/teams?includeIds=${encodeURIComponent(
              encodeJsonStringSync(['x'.repeat(129)])
            )}`
          )
        )
      )

      expect(response.status).toBe(400)
      expect(requests).toEqual([])
    })
  )

  it.effect('applies include list normalization on workspace directory requests', () =>
    Effect.gen(function* () {
      const requests: unknown[] = []

      const server = yield* app({
        listWorkspaces: (_, request) => {
          requests.push(request)

          return Effect.succeed({
            items: [],
            included: [],
            pageInfo: { hasNextPage: false }
          })
        }
      })

      const includeIds = ['workspace-1', 'workspace-2', 'workspace-1']

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request(
            `http://localhost/v1/scope-directory/workspaces?includeIds=${encodeURIComponent(encodeJsonStringSync(includeIds))}`
          )
        )
      )

      expect(response.status).toBe(200)
      expect(requests).toEqual([{ includeIds: ['workspace-1', 'workspace-2'] }])
    })
  )

  it.effect('workspace directory rejects include lists containing non-string values', () =>
    Effect.gen(function* () {
      const server = yield* app({})
      const includeIds = ['workspace-1', 123, null]

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request(
            `http://localhost/v1/scope-directory/workspaces?includeIds=${encodeURIComponent(encodeJsonStringSync(includeIds))}`
          )
        )
      )

      expect(response.status).toBe(400)
    })
  )

  it.effect('workspace directory rejects include lists beyond the public bound', () =>
    Effect.gen(function* () {
      const server = yield* app({})
      const includeIds = Array.from({ length: 9 }, (_, index) => `workspace-${index}`)

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request(
            `http://localhost/v1/scope-directory/workspaces?includeIds=${encodeURIComponent(encodeJsonStringSync(includeIds))}`
          )
        )
      )

      expect(response.status).toBe(400)
    })
  )

  it.effect('rejects workspace includeIds that exceed id length bound', () =>
    Effect.gen(function* () {
      const requests: unknown[] = []

      const server = yield* app({
        listWorkspaces: () => {
          requests.push('read')

          return Effect.succeed({
            items: [],
            included: [],
            pageInfo: { hasNextPage: false }
          })
        }
      })

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request(
            `http://localhost/v1/scope-directory/workspaces?includeIds=${encodeURIComponent(encodeJsonStringSync(['x'.repeat(129)]))}`
          )
        )
      )

      expect(response.status).toBe(400)
      expect(requests).toEqual([])
    })
  )

  it.effect('team directory rejects cursor longer than cursor maximum without invoking team query', () =>
    Effect.gen(function* () {
      const requests: unknown[] = []

      const server = yield* app({
        listTeams: () => {
          requests.push('read')

          return Effect.succeed({
            items: [],
            included: [],
            pageInfo: { hasNextPage: false }
          })
        }
      })

      const response = yield* Effect.promise(() =>
        server.handle(
          new Request(`http://localhost/v1/scope-directory/workspaces/workspace-1/teams?cursor=${'x'.repeat(513)}`)
        )
      )

      expect(response.status).toBe(400)
      expect(requests).toEqual([])
    })
  )

  it.effect('workspace directory rejects cursor longer than cursor maximum without invoking workspace query', () =>
    Effect.gen(function* () {
      const requests: unknown[] = []

      const server = yield* app({
        listWorkspaces: () => {
          requests.push('read')

          return Effect.succeed({
            items: [],
            included: [],
            pageInfo: { hasNextPage: false }
          })
        }
      })

      const response = yield* Effect.promise(() =>
        server.handle(new Request(`http://localhost/v1/scope-directory/workspaces?cursor=${'y'.repeat(513)}`))
      )

      expect(response.status).toBe(400)
      expect(requests).toEqual([])
    })
  )
})
