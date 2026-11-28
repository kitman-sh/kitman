import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import type { Follow, FollowList, FollowListQuery } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { FollowingService } from '../services/following.service'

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

const follow: Follow = {
  id: 'follow-1',
  workspaceId: 'ws_1',
  target: { kind: 'task', taskId: 'task-1' },
  preset: 'attention',
  createdAt: '2026-07-28T20:00:00.000Z',
  updatedAt: '2026-07-28T20:00:00.000Z'
}

function createTestApp() {
  return Effect.gen(function* () {
    const listCalls: Array<{ readonly workspaceId: string; readonly options: FollowListQuery | undefined }> = []

    const context = Context.empty().pipe(
      Context.add(
        FollowingService,
        FollowingService.of({
          list: (actor, workspaceId, options) => {
            listCalls.push({ workspaceId, options })

            return Effect.succeed({
              items: actor.actorId === 'user_1' && workspaceId === 'ws_1' ? [follow] : [],
              pageInfo: { limit: options?.limit ?? 100, hasNextPage: false as const }
            })
          },
          follow: (_actor, _workspaceId, input) => Effect.succeed({ ...follow, target: input.target }),
          unfollow: (_actor, _workspaceId, followId) =>
            followId === follow.id
              ? Effect.succeed({ deleted: true as const })
              : Effect.fail(new TestFailure({ message: 'not found' }))
        })
      )
    )

    return {
      app: yield* createApp({
        context,
        config: testConfig,
        // SAFETY: test double; only the members this test exercises are provided.
        auth: {
          handler: () => new Response('auth'),
          api: {
            getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
            getAgentSession: () => Promise.resolve(null)
          }
        } as never
      }),
      listCalls
    }
  })
}

describe('Following routes', () => {
  it.effect('creates, lists, and removes a Task follow through the public contract', () =>
    Effect.gen(function* () {
      const { app, listCalls } = yield* createTestApp()

      const created = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/follows', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ target: { kind: 'task', taskId: 'task-1' }, preset: 'attention' })
          })
        )
      )

      expect(created.status).toBe(200)
      yield* Effect.promise(() =>
        expect(created.json()).resolves.toMatchObject({ target: { kind: 'task', taskId: 'task-1' } })
      )

      const listed = yield* Effect.promise(() => app.handle(new Request('http://localhost/v1/workspaces/ws_1/follows')))
      expect(listed.status).toBe(200)
      yield* Effect.promise(() =>
        expect(listed.json()).resolves.toEqual({
          items: [follow],
          pageInfo: { limit: 100, hasNextPage: false }
        } satisfies FollowList)
      )

      const paged = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/follows?limit=1&cursor=opaque-next-page'))
      )

      expect(paged.status).toBe(200)
      yield* Effect.promise(() =>
        expect(paged.json()).resolves.toMatchObject({ pageInfo: { limit: 1, hasNextPage: false } })
      )
      expect(listCalls).toEqual([
        { workspaceId: 'ws_1', options: {} },
        { workspaceId: 'ws_1', options: { limit: 1, cursor: 'opaque-next-page' } }
      ])

      const removed = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/follows/follow-1', { method: 'DELETE' }))
      )

      expect(removed.status).toBe(200)
      yield* Effect.promise(() => expect(removed.json()).resolves.toEqual({ deleted: true }))
    })
  )
})
