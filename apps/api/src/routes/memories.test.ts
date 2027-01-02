import { encodeJsonStringSync } from '@kitman/core/json'
import { toIso } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import type { Memory } from '@kitman/core'
import type { CitedSubject } from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { hiding } from '../cited-proposals.test-support'
import { ForbiddenError } from '../http-error'
import type { AppConfigValue } from '../infra/config'
import { MemoryService } from '../services/memory.service'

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

function createTestApp<R>(context: Context.Context<R>, hidden: readonly CitedSubject[] = []) {
  return createApp({
    context: Context.merge(context, hiding(hidden)),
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
}

const memory = (overrides: Partial<Memory> = {}): Memory => ({
  id: 'memory-1',
  workspaceId: 'ws_1',
  scopeType: 'team',
  scopeId: 'team-1',
  kind: 'rule',
  content: 'Use team vocabulary.',
  status: 'accepted',
  confidence: 'medium',
  sourceType: 'user',
  createdByActorType: 'human',
  createdByActorId: 'user_1',
  createdAt: toIso(0),
  updatedAt: toIso(0),
  ...overrides
})

describe('Memory routes', () => {
  it.effect('lists accepted Memory by default', () =>
    Effect.gen(function* () {
      let received: { workspaceId: string; status?: string } | undefined

      const context = Context.empty().pipe(
        Context.add(
          MemoryService,
          MemoryService.of({
            list: (_actor, workspaceId, query) => {
              received = {
                workspaceId,
                ...(query?.status === undefined ? undefined : { status: query.status })
              }

              return Effect.succeed({ items: [memory()] })
            },
            proposals: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            edit: () => Effect.fail(new TestFailure({ message: 'not used' })),
            propose: () => Effect.fail(new TestFailure({ message: 'not used' })),
            approve: () => Effect.fail(new TestFailure({ message: 'not used' })),
            reject: () => Effect.fail(new TestFailure({ message: 'not used' })),
            deprecate: () => Effect.fail(new TestFailure({ message: 'not used' })),
            withdraw: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/memories'))
      )

      expect(response.status).toBe(200)
      expect(received).toEqual({ workspaceId: 'ws_1', status: undefined })
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual({ items: [memory()] }))
    })
  )

  it.effect('leaves out proposed Memory citing a Transcript the person may not read', () =>
    Effect.gen(function* () {
      const context = Context.empty().pipe(
        Context.add(
          MemoryService,
          // SAFETY: test double; only the members this test exercises are provided.
          MemoryService.of({
            list: () =>
              Effect.succeed({
                items: [memory({ status: 'proposed' }), memory({ id: 'memory-2', status: 'proposed' })]
              })
          } as never)
        )
      )

      const app = yield* createTestApp(context, [{ kind: 'memory', id: 'memory-2' }])

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/memories?status=proposed'))
      )

      const listed: unknown = yield* Effect.promise(() => response.json())

      expect(listed).toEqual({ items: [memory({ status: 'proposed' })] })
    })
  )

  it.effect('returns the cursor to older Memory with the page', () =>
    Effect.gen(function* () {
      const context = Context.empty().pipe(
        Context.add(
          MemoryService,
          // SAFETY: test double; only the members this test exercises are provided.
          MemoryService.of({
            list: () => Effect.succeed({ items: [memory()], nextCursor: 'older' })
          } as never)
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/memories?missionId=mission-1'))
      )

      yield* Effect.promise(() => expect(response.json()).resolves.toEqual({ items: [memory()], nextCursor: 'older' }))
    })
  )

  it.effect('passes review queue filters to the Memory service', () =>
    Effect.gen(function* () {
      let receivedStatus: string | undefined

      const context = Context.empty().pipe(
        Context.add(
          MemoryService,
          MemoryService.of({
            list: (_actor, _workspaceId, query) => {
              receivedStatus = query?.status

              return Effect.succeed({ items: [memory({ status: 'proposed' })] })
            },
            proposals: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            edit: () => Effect.fail(new TestFailure({ message: 'not used' })),
            propose: () => Effect.fail(new TestFailure({ message: 'not used' })),
            approve: () => Effect.fail(new TestFailure({ message: 'not used' })),
            reject: () => Effect.fail(new TestFailure({ message: 'not used' })),
            deprecate: () => Effect.fail(new TestFailure({ message: 'not used' })),
            withdraw: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/memories?status=proposed'))
      )

      expect(response.status).toBe(200)
      expect(receivedStatus).toBe('proposed')
    })
  )

  it.effect('proposes Memory through the Memory service', () =>
    Effect.gen(function* () {
      let receivedBody: unknown

      const context = Context.empty().pipe(
        Context.add(
          MemoryService,
          MemoryService.of({
            list: () => Effect.fail(new TestFailure({ message: 'not used' })),
            proposals: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            edit: () => Effect.fail(new TestFailure({ message: 'not used' })),
            propose: (_actor, _workspaceId, input) => {
              receivedBody = input

              return Effect.succeed(memory({ status: 'proposed', ...input }))
            },
            approve: () => Effect.fail(new TestFailure({ message: 'not used' })),
            reject: () => Effect.fail(new TestFailure({ message: 'not used' })),
            deprecate: () => Effect.fail(new TestFailure({ message: 'not used' })),
            withdraw: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/memories/propose', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              scopeType: 'team',
              scopeId: 'team-1',
              content: 'Use team vocabulary.'
            })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(receivedBody).toEqual({
        scopeType: 'team',
        scopeId: 'team-1',
        content: 'Use team vocabulary.'
      })
    })
  )

  it.effect('runs Memory review transitions and returns authorization failures', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          MemoryService,
          MemoryService.of({
            list: () => Effect.fail(new TestFailure({ message: 'not used' })),
            proposals: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            edit: () => Effect.fail(new TestFailure({ message: 'not used' })),
            propose: () => Effect.fail(new TestFailure({ message: 'not used' })),
            approve: (_actor, memoryId) => {
              calls.push(`approve:${memoryId}`)

              return Effect.succeed({
                memory: memory({ id: memoryId, status: 'accepted', approvedByUserId: 'user_1' })
              })
            },
            reject: () => Effect.fail(new ForbiddenError('Workspace owner or admin required')),
            deprecate: () => Effect.fail(new TestFailure({ message: 'not used' })),
            withdraw: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const approveResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/memories/memory-1/approve', { method: 'POST' }))
      )

      const rejectResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/memories/memory-1/reject', { method: 'POST' }))
      )

      expect(approveResponse.status).toBe(200)
      expect(calls).toEqual(['approve:memory-1'])
      yield* Effect.promise(() =>
        expect(approveResponse.json()).resolves.toEqual({
          memory: memory({ status: 'accepted', approvedByUserId: 'user_1' })
        })
      )
      expect(rejectResponse.status).toBe(403)
      yield* Effect.promise(() =>
        expect(rejectResponse.json()).resolves.toEqual({
          error: { code: 'forbidden', message: 'Workspace owner or admin required' }
        })
      )
    })
  )

  it.effect('edits proposed Memory with words that fit, and refuses empty ones', () =>
    Effect.gen(function* () {
      const edits: unknown[] = []

      const app = yield* createTestApp(
        Context.empty().pipe(
          Context.add(
            MemoryService,
            MemoryService.of({
              list: () => Effect.fail(new TestFailure({ message: 'not used' })),
              proposals: () => Effect.fail(new TestFailure({ message: 'not used' })),
              get: () => Effect.fail(new TestFailure({ message: 'not used' })),
              propose: () => Effect.fail(new TestFailure({ message: 'not used' })),
              edit: (_actor, memoryId, input) =>
                Effect.sync(() => (edits.push([memoryId, input]), memory({ status: 'proposed', ...input }))),
              approve: () => Effect.fail(new TestFailure({ message: 'not used' })),
              reject: () => Effect.fail(new TestFailure({ message: 'not used' })),
              deprecate: () => Effect.fail(new TestFailure({ message: 'not used' })),
              withdraw: () => Effect.fail(new TestFailure({ message: 'not used' }))
            })
          )
        )
      )

      const edit = (content: string) =>
        Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/memories/memory-1', {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync({ content })
            })
          )
        )

      expect((yield* edit('')).status).toBe(400)
      expect((yield* edit('Use TestClock.')).status).toBe(200)
      expect(edits).toEqual([['memory-1', { content: 'Use TestClock.' }]])
    })
  )
})
