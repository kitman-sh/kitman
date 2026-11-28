import { encodeJsonStringSync } from '@kitman/core/json'
import { toIso } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import type { Session, SessionUpdate } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { ForbiddenError } from '../http-error'
import type { AppConfigValue } from '../infra/config'
import { SessionService } from '../services/session.service'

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

function createTestApp<R>(context: Context.Context<R>) {
  return createApp({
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
  })
}

const session = (overrides: Partial<Session> = {}): Session => ({
  id: 'session-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  actorType: 'human',
  actorId: 'user_1',
  actorName: 'user_1',
  status: 'active',
  startedAt: toIso(0),
  createdAt: toIso(0),
  updatedAt: toIso(0),
  ...overrides
})

const update = (overrides: Partial<SessionUpdate> = {}): SessionUpdate => ({
  id: 'update-1',
  sessionId: 'session-1',
  taskId: 'task-1',
  kind: 'decision',
  content: 'Use work_sessions.',
  metadata: {},
  createdAt: toIso(0),
  ...overrides
})

describe('Session routes', () => {
  it.effect('creates and lists Sessions for a Task', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          SessionService,
          SessionService.of({
            create: (_actor, taskId, input) => {
              calls.push(`create:${taskId}:${input.summary}`)

              return Effect.succeed(
                session({
                  taskId,
                  ...(input.summary === undefined ? undefined : { summary: input.summary })
                })
              )
            },
            list: (_actor, taskId) => {
              calls.push(`list:${taskId}`)

              return Effect.succeed({ items: [session({ taskId })] })
            },
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listUpdates: () => Effect.fail(new TestFailure({ message: 'not used' })),
            end: () => Effect.fail(new TestFailure({ message: 'not used' })),
            recordUpdate: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const createResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/tasks/task-1/sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ summary: 'Starting work.' })
          })
        )
      )

      const listResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/tasks/task-1/sessions'))
      )

      expect(createResponse.status).toBe(200)
      expect(listResponse.status).toBe(200)
      expect(calls).toEqual(['create:task-1:Starting work.', 'list:task-1'])
    })
  )

  it.effect('records SessionUpdates and ends Sessions', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          SessionService,
          SessionService.of({
            create: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listUpdates: () => Effect.fail(new TestFailure({ message: 'not used' })),
            recordUpdate: (_actor, sessionId, input) => {
              calls.push(`update:${sessionId}:${input.kind}`)

              return Effect.succeed(update({ sessionId, kind: input.kind, content: input.content }))
            },
            end: (_actor, sessionId, input) => {
              calls.push(`end:${sessionId}:${input.summary}`)

              return Effect.succeed(
                session({
                  id: sessionId,
                  status: 'ended',
                  ...(input.summary === undefined ? undefined : { summary: input.summary }),
                  endedAt: toIso(1)
                })
              )
            }
          })
        )
      )

      const app = yield* createTestApp(context)

      const updateResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/sessions/session-1/updates', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ kind: 'decision', content: 'Use work_sessions.' })
          })
        )
      )

      const endResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/sessions/session-1/end', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ summary: 'Done.' })
          })
        )
      )

      expect(updateResponse.status).toBe(200)
      expect(endResponse.status).toBe(200)
      expect(calls).toEqual(['update:session-1:decision', 'end:session-1:Done.'])
      yield* Effect.promise(() => expect(updateResponse.json()).resolves.toEqual(update()))
      yield* Effect.promise(() =>
        expect(endResponse.json()).resolves.toEqual(session({ status: 'ended', summary: 'Done.', endedAt: toIso(1) }))
      )
    })
  )

  it.effect('lists SessionUpdates for a Session', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          SessionService,
          SessionService.of({
            create: () => Effect.fail(new TestFailure({ message: 'not used' })),
            list: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listUpdates: (_actor, sessionId) => {
              calls.push(`updates:${sessionId}`)

              return Effect.succeed({ items: [update({ sessionId })] })
            },
            recordUpdate: () => Effect.fail(new TestFailure({ message: 'not used' })),
            end: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/sessions/session-1/updates'))
      )

      expect(response.status).toBe(200)
      expect(calls).toEqual(['updates:session-1'])
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual({ items: [update()] }))
    })
  )

  it.effect('returns forbidden responses from Session authorization', () =>
    Effect.gen(function* () {
      const context = Context.empty().pipe(
        Context.add(
          SessionService,
          SessionService.of({
            create: () => Effect.fail(new ForbiddenError('Workspace membership required')),
            list: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listUpdates: () => Effect.fail(new TestFailure({ message: 'not used' })),
            end: () => Effect.fail(new TestFailure({ message: 'not used' })),
            recordUpdate: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/tasks/task-1/sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({})
          })
        )
      )

      expect(response.status).toBe(403)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({
          error: { code: 'forbidden', message: 'Workspace membership required' }
        })
      )
    })
  )
})
