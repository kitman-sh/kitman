import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import type { ContextPackRetrievedContext, ContextPackResult } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { BadRequestError, ForbiddenError, NotFoundError } from '../http-error'
import type { AppConfigValue } from '../infra/config'
import { ContextPackService } from '../services/context-pack.service'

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

const contextPack = (overrides: Partial<ContextPackResult> = {}): ContextPackResult => ({
  contextPackId: 'context-pack-1',
  mode: 'implementation',
  contentMarkdown: '# Kitman Context Pack\n\n## Mode\nimplementation',
  ...overrides
})

const retrievedContext = (overrides: Partial<ContextPackRetrievedContext> = {}): ContextPackRetrievedContext => ({
  contextPackId: 'context-pack-1',
  ref: { kind: 'memory', id: 'memory-1', label: 'Use team vocabulary.' },
  contentMarkdown: '# Memory\n\nUse team vocabulary.',
  safety: { rawContentIncluded: false, notes: ['Sanitized fields only.'] },
  ...overrides
})

describe('ContextPack routes', () => {
  it.effect('generates ContextPacks for Tasks', () =>
    Effect.gen(function* () {
      let received: { taskId: string; mode?: string } | undefined

      const context = Context.empty().pipe(
        Context.add(
          ContextPackService,
          ContextPackService.of({
            generate: (_actor, taskId, input) => {
              received = { taskId, ...(input.mode === undefined ? undefined : { mode: input.mode }) }

              return Effect.succeed(contextPack({ mode: input.mode ?? 'implementation' }))
            },
            get: () => Effect.fail(new TestFailure({ message: 'not used' })),
            latest: () => Effect.fail(new TestFailure({ message: 'not used' })),
            retrieve: () => Effect.fail(new TestFailure({ message: 'not used' })),
            invalidateTask: () => Effect.void
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/tasks/task-1/context-packs', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ mode: 'planning' })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(received).toEqual({ taskId: 'task-1', mode: 'planning' })
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual(contextPack({ mode: 'planning' })))
    })
  )

  it.effect('retrieves ContextPacks by id and latest by Task mode', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          ContextPackService,
          ContextPackService.of({
            generate: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: (_actor, contextPackId) => {
              calls.push(`get:${contextPackId}`)

              return Effect.succeed(contextPack({ contextPackId }))
            },
            latest: (_actor, taskId, query) => {
              calls.push(`latest:${taskId}:${query?.mode}`)

              return Effect.succeed(
                contextPack({ contextPackId: 'context-pack-latest', mode: query?.mode ?? 'implementation' })
              )
            },
            retrieve: (_actor, input) => {
              calls.push(`retrieve:${input.contextPackId}:${input.ref.kind}:${input.ref.id}`)

              return Effect.succeed(retrievedContext(input))
            },
            invalidateTask: () => Effect.void
          })
        )
      )

      const app = yield* createTestApp(context)

      const getResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/context-packs/context-pack-1'))
      )

      const latestResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/tasks/task-1/context-packs/latest?mode=review'))
      )

      const retrievalResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/context-packs/context-pack-1/retrieval-refs/resolve', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ kind: 'memory', id: 'memory-1', label: 'Use team vocabulary.' })
          })
        )
      )

      expect(getResponse.status).toBe(200)
      expect(latestResponse.status).toBe(200)
      expect(retrievalResponse.status).toBe(200)
      expect(calls).toEqual(['get:context-pack-1', 'latest:task-1:review', 'retrieve:context-pack-1:memory:memory-1'])
      yield* Effect.promise(() => expect(getResponse.json()).resolves.toEqual(contextPack()))
      yield* Effect.promise(() =>
        expect(latestResponse.json()).resolves.toEqual(
          contextPack({ contextPackId: 'context-pack-latest', mode: 'review' })
        )
      )
      yield* Effect.promise(() => expect(retrievalResponse.json()).resolves.toEqual(retrievedContext()))
    })
  )

  it.effect('returns authorization, missing latest, and too-large failures', () =>
    Effect.gen(function* () {
      const context = Context.empty().pipe(
        Context.add(
          ContextPackService,
          ContextPackService.of({
            generate: () => Effect.fail(new BadRequestError('ContextPack markdown exceeded 100000 characters')),
            get: () => Effect.fail(new ForbiddenError('Workspace membership required')),
            latest: () => Effect.fail(new NotFoundError('ContextPack not found')),
            retrieve: () => Effect.fail(new NotFoundError('ContextPack retrieval reference not found')),
            invalidateTask: () => Effect.void
          })
        )
      )

      const app = yield* createTestApp(context)

      const generateResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/tasks/task-1/context-packs', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({})
          })
        )
      )

      const getResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/context-packs/context-pack-1'))
      )

      const latestResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/tasks/task-1/context-packs/latest'))
      )

      expect(generateResponse.status).toBe(400)
      expect(getResponse.status).toBe(403)
      expect(latestResponse.status).toBe(404)
      yield* Effect.promise(() =>
        expect(generateResponse.json()).resolves.toEqual({
          error: { code: 'bad_request', message: 'ContextPack markdown exceeded 100000 characters' }
        })
      )
      yield* Effect.promise(() =>
        expect(getResponse.json()).resolves.toEqual({
          error: { code: 'forbidden', message: 'Workspace membership required' }
        })
      )
      yield* Effect.promise(() =>
        expect(latestResponse.json()).resolves.toEqual({
          error: { code: 'not_found', message: 'ContextPack not found' }
        })
      )
    })
  )
})
