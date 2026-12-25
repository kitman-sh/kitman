import { describe, expect, it } from '@effect/vitest'
import { PolicyStore, type PolicyStoreValue } from '@kitman/application'
import type { PolicyBlockSummary } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { ForbiddenError, NotFoundError } from '../http-error'
import { RunService } from '../services/run.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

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

const summary: PolicyBlockSummary = {
  policy: 'webSearch',
  level: 'team',
  teamId: 'team-1',
  blockedByActorType: 'human',
  blockedByActorId: 'user_1',
  blockedAt: '2026-12-25T00:00:00.000Z'
}

const appWith = (store: Partial<PolicyStoreValue>, hiddenTeamId?: string, runWorkspaceId = 'ws_1') =>
  createApp({
    context: Context.empty().pipe(
      Context.add(
        PolicyStore,
        PolicyStore.of({
          block: () => Effect.fail(new TestFailure({ message: 'not used' })),
          unblock: () => Effect.fail(new TestFailure({ message: 'not used' })),
          list: () => Effect.fail(new TestFailure({ message: 'not used' })),
          blockedForRun: () => Effect.fail(new TestFailure({ message: 'not used' })),
          ...store
        })
      ),
      Context.add(
        RunService,
        // SAFETY: test double; only the members this test exercises are provided.
        RunService.of({
          get: (id: string) =>
            id === 'unknown'
              ? Effect.fail(new NotFoundError('Run not found'))
              : Effect.succeed({ id, workspaceId: runWorkspaceId, teamId: 'team-1' })
        } as never)
      ),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: (_actor, workspaceId) =>
            workspaceId === 'ws_1'
              ? Effect.succeed({
                  workspaceRole: 'member',
                  ...(hiddenTeamId === undefined ? undefined : { hiddenTeamIds: new Set([hiddenTeamId]) })
                })
              : Effect.fail(new ForbiddenError('Not a member of this Workspace'))
        })
      )
    ),
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })

type Body = Readonly<Record<string, string>>

const request = (method: string, path: string, body?: Body) =>
  new Request(`http://localhost/v1/workspaces/ws_1/${path}`, {
    method,
    ...(body === undefined
      ? undefined
      : { headers: { 'content-type': 'application/json' }, body: encodeJsonStringSync(body) })
  })

const actor = { actorType: 'human', actorId: 'user_1', userId: 'user_1', workspaceRole: 'member' }

describe('Policy routes', () => {
  it.effect('blocks, lists and lifts a policy at the Workspace, a Team and a Run, as the actor', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []

      const app = yield* appWith({
        block: input => Effect.sync(() => (calls.push(['block', input]), summary)),
        unblock: input => Effect.sync(() => void calls.push(['unblock', input])),
        list: input => Effect.sync(() => (calls.push(['list', input]), [summary]))
      })

      const send = (method: string, path: string, body?: Body) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() => app.handle(request(method, path, body)))

          return { status: response.status, body: yield* Effect.promise(() => response.json()) }
        })

      for (const [query, scope] of [
        ['level=workspace', { level: 'workspace' }],
        ['teamId=team-1', { teamId: 'team-1' }],
        ['runId=run-1', { runId: 'run-1' }]
      ] as const) {
        calls.length = 0

        expect(yield* send('PUT', 'policies/webSearch', scope)).toEqual({ status: 200, body: summary })
        expect(yield* send('GET', `policies?${query}`)).toEqual({ status: 200, body: { items: [summary] } })
        expect(yield* send('DELETE', `policies/webSearch?${query}`)).toEqual({
          status: 200,
          body: { unblocked: 'webSearch' }
        })
        expect(calls).toEqual([
          ['block', { workspaceId: 'ws_1', scope, policy: 'webSearch', actor }],
          ['list', { workspaceId: 'ws_1', scope }],
          ['unblock', { workspaceId: 'ws_1', scope, policy: 'webSearch', actor }]
        ])
      }
    })
  )

  it.effect('refuses a policy Kitman does not have, and a request that names no level or two', () =>
    Effect.gen(function* () {
      const app = yield* appWith({ block: () => Effect.succeed(summary), list: () => Effect.succeed([]) })

      const status = (method: string, path: string, body?: Body) =>
        Effect.map(
          Effect.promise(() => app.handle(request(method, path, body))),
          response => response.status
        )

      expect(yield* status('PUT', 'policies/everything', { level: 'workspace' })).toBe(400)
      expect(yield* status('PUT', 'policies/webSearch', {})).toBe(400)
      expect(yield* status('PUT', 'policies/webSearch', { level: 'team' })).toBe(400)
      expect(yield* status('PUT', 'policies/webSearch', { level: 'workspace', runId: 'run-1' })).toBe(400)
      expect(yield* status('GET', 'policies')).toBe(400)
      expect(yield* status('DELETE', 'policies/webSearch')).toBe(400)
    })
  )

  it.effect("answers for a Run of a Workspace the actor is not in as for one that doesn't exist", () =>
    Effect.gen(function* () {
      const app = yield* appWith({}, undefined, 'ws_2')

      const answer = (method: string, path: string, body?: Body) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() => app.handle(request(method, path, body)))
          const { error } = yield* Effect.promise(() => response.json())

          return { status: response.status, code: error?.code, message: error?.message }
        })

      for (const ask of [
        (runId: string) => answer('GET', `policies?runId=${runId}`),
        (runId: string) => answer('PUT', 'policies/webSearch', { runId }),
        (runId: string) => answer('DELETE', `policies/webSearch?runId=${runId}`)
      ]) {
        const foreign = yield* ask('run-1')

        expect(foreign).toMatchObject({ status: 404, message: 'Run not found' })
        expect(foreign).toEqual(yield* ask('unknown'))
      }
    })
  )

  it.effect('refuses a Run of a Team hidden from who asks', () =>
    Effect.gen(function* () {
      const app = yield* appWith({ block: () => Effect.succeed(summary) }, 'team-1')

      const response = yield* Effect.promise(() => app.handle(request('PUT', 'policies/webSearch', { runId: 'run-1' })))

      expect([403, 404]).toContain(response.status)
    })
  )
})
