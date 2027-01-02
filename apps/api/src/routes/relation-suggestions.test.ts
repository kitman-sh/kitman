import { describe, expect, it } from '@effect/vitest'
import { RelationSuggestionsService, type RelationSuggestionActor } from '@kitman/application'
import type { RelationSuggestionList, RelationSuggestionRecord } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { publicOperationDescriptors } from '@kitman-sh/sdk/operations'
import { Effect, Layer, Match, Schema } from 'effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { generatedCodeModeRoutes } from '../auth/code-mode-routes.generated'
import { errorStatus } from '../error-status'
import { HttpError } from '../http-error'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { RelationSuggestionRoutes } from './relation-suggestions'

const inStepOf = (actor: RelationSuggestionActor): boolean | undefined =>
  Match.value(actor).pipe(
    Match.when({ actorType: 'agent' }, () => true),
    Match.when({ actorType: 'delegated_agent' }, delegated => delegated.inStep),
    Match.when({ actorType: 'human' }, () => undefined),
    Match.exhaustive
  )

const sampleList: RelationSuggestionList = {
  mode: 'lexical_only',
  lexicalReason: 'no_embedder',
  items: []
}

const sampleRecord: RelationSuggestionRecord = {
  id: 'rs-1',
  workspaceId: 'ws-1',
  taskId: 'task-1',
  candidateTaskId: 'task-2',
  source: 'similar',
  runId: null,
  step: null,
  verdict: null,
  reason: null,
  state: 'dismissed',
  decidedBy: 'user-1',
  decidedAt: '2026-12-31T21:00:00.000Z',
  impressionId: null,
  createdAt: '2026-12-31T21:00:00.000Z',
  updatedAt: '2026-12-31T21:00:00.000Z'
}

const ErrorCodeResponse = Schema.Struct({
  error: Schema.Struct({ code: Schema.String })
})

const decodeErrorCode = Schema.decodeUnknownEffect(ErrorCodeResponse)

const makeTestApp = (actor: ActorContext) =>
  Effect.gen(function* () {
    const seen: Array<{
      readonly action: string
      readonly inStep?: boolean | undefined
      readonly impressionId?: string | undefined
    }> = []

    const workspaceAccessStub = WorkspaceAccessService.of({
      requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
    })

    const layer = Layer.mergeAll(
      Layer.succeed(WorkspaceAccessService, workspaceAccessStub),
      Layer.succeed(RelationSuggestionsService, {
        upsert: () => Effect.die('unused'),
        list: input => {
          seen.push({ action: 'list' })
          expect(input.workspaceId).toBe('ws-1')
          expect(input.taskRef).toBe('ENG-1')

          return Effect.succeed(sampleList)
        },
        accept: input => {
          seen.push({ action: 'accept', inStep: inStepOf(input.actor), impressionId: input.impressionId })

          return Effect.succeed({
            suggestion: { ...sampleRecord, state: 'accepted', impressionId: input.impressionId ?? null },
            relation: { id: 'rel-1', kind: input.kind, taskId: 'task-1', relatedTaskId: 'task-2' }
          })
        },
        dismiss: input => {
          seen.push({ action: 'dismiss', inStep: inStepOf(input.actor), impressionId: input.impressionId })

          return Effect.succeed({ ...sampleRecord, impressionId: input.impressionId ?? null })
        }
      })
    )

    const runWithLayer = yield* Effect.context<RelationSuggestionsService | WorkspaceAccessService>().pipe(
      Effect.provide(layer),
      Effect.map(context => Effect.runPromiseWith(context))
    )

    const app = new Elysia()
      .onError(({ error, set }) => {
        if (error instanceof HttpError) {
          set.status = error.status

          return { error: { code: error.code, message: error.message } }
        }

        set.status = errorStatus(error)

        return {
          error: {
            code: 'error',
            message: error instanceof Error ? error.message : 'Request failed'
          }
        }
      })
      .derive(() => ({
        actor,
        run: (effect: Effect.Effect<unknown, Error, RelationSuggestionsService | WorkspaceAccessService>) =>
          runWithLayer(effect)
      }))
      .use(RelationSuggestionRoutes)

    return { app, seen }
  })

describe('RelationSuggestionRoutes & parity surfaces', () => {
  it('registers SDK operations and Code Mode routes for list, accept, and dismiss', () => {
    const listOp = publicOperationDescriptors.find(op => op.name === 'listTaskRelationSuggestions')
    const acceptOp = publicOperationDescriptors.find(op => op.name === 'acceptTaskRelationSuggestion')
    const dismissOp = publicOperationDescriptors.find(op => op.name === 'dismissTaskRelationSuggestion')

    expect(listOp?.namespacePath).toEqual(['teamTasks', 'suggestions', 'list'])
    expect(listOp?.readOnly).toBe(true)
    expect(acceptOp?.namespacePath).toEqual(['teamTasks', 'suggestions', 'accept'])
    expect(dismissOp?.namespacePath).toEqual(['teamTasks', 'suggestions', 'dismiss'])

    expect(generatedCodeModeRoutes['GET /v1/workspaces/{}/tasks/{}/suggestions']).toEqual({
      operation: 'teamTasks.suggestions.list',
      readOnly: true
    })
    expect(generatedCodeModeRoutes['POST /v1/workspaces/{}/tasks/{}/suggestions/{}/accept']).toEqual({
      operation: 'teamTasks.suggestions.accept',
      readOnly: false
    })
    expect(generatedCodeModeRoutes['POST /v1/workspaces/{}/tasks/{}/suggestions/{}/dismiss']).toEqual({
      operation: 'teamTasks.suggestions.dismiss',
      readOnly: false
    })
  })

  it.effect('serves GET /suggestions, POST /accept, and POST /dismiss for a human actor', () =>
    Effect.gen(function* () {
      const { app, seen } = yield* makeTestApp({ actorType: 'human', actorId: 'user-1', userId: 'user-1' })

      const listRes = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions'))
      )

      expect(listRes.status).toBe(200)

      const acceptRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/accept', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ kind: 'duplicate', impressionId: 'imp-1' })
          })
        )
      )

      expect(acceptRes.status).toBe(200)

      const dismissRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/dismiss', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ impressionId: 'imp-1' })
          })
        )
      )

      expect(dismissRes.status).toBe(200)
      expect(seen).toEqual([
        { action: 'list' },
        { action: 'accept', inStep: undefined, impressionId: 'imp-1' },
        { action: 'dismiss', inStep: undefined, impressionId: 'imp-1' }
      ])
    })
  )

  it.effect('returns 403 for autonomous agent actors on accept and dismiss', () =>
    Effect.gen(function* () {
      const { app, seen } = yield* makeTestApp({
        actorType: 'agent',
        actorId: 'agent-1',
        agentId: 'agent-1'
      })

      const acceptRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/accept', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ kind: 'duplicate', personsWords: 'accept it' })
          })
        )
      )

      const dismissRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/dismiss', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ personsWords: 'dismiss it' })
          })
        )
      )

      expect(acceptRes.status).toBe(403)
      expect(dismissRes.status).toBe(403)
      expect(seen).toEqual([])
    })
  )

  it.effect('returns 403 for delegated_agent with inStep: true on accept and dismiss', () =>
    Effect.gen(function* () {
      const { app, seen } = yield* makeTestApp({
        actorType: 'delegated_agent',
        actorId: 'agent-step-1',
        delegatedByUserId: 'user-1',
        toolName: 'kitman-step',
        credentialType: 'agent_auth',
        inStep: true
      })

      const acceptRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/accept', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ kind: 'duplicate', personsWords: 'accept it' })
          })
        )
      )

      const dismissRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/dismiss', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ personsWords: 'dismiss it' })
          })
        )
      )

      expect(acceptRes.status).toBe(403)
      expect(dismissRes.status).toBe(403)
      expect(seen).toEqual([])
    })
  )

  it.effect('returns 403 persons_words_missing for delegated_agent missing personsWords on accept and dismiss', () =>
    Effect.gen(function* () {
      const { app, seen } = yield* makeTestApp({
        actorType: 'delegated_agent',
        actorId: 'agent-own-1',
        delegatedByUserId: 'user-1',
        toolName: 'claude-code',
        credentialType: 'agent_auth'
      })

      const acceptRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/accept', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ kind: 'duplicate' })
          })
        )
      )

      const dismissRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/dismiss', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ personsWords: '   ' })
          })
        )
      )

      const acceptBody = yield* decodeErrorCode(yield* Effect.promise(() => acceptRes.json()))
      const dismissBody = yield* decodeErrorCode(yield* Effect.promise(() => dismissRes.json()))

      expect(acceptRes.status).toBe(403)
      expect(acceptBody.error.code).toBe('persons_words_missing')
      expect(dismissRes.status).toBe(403)
      expect(dismissBody.error.code).toBe('persons_words_missing')
      expect(seen).toEqual([])
    })
  )

  it.effect('returns 403 for non-agent_auth delegated_agent on accept and dismiss', () =>
    Effect.gen(function* () {
      const { app, seen } = yield* makeTestApp({
        actorType: 'delegated_agent',
        actorId: 'loop-pm-1',
        delegatedByUserId: 'user-1',
        toolName: 'loop-pm'
      })

      const acceptRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/accept', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ kind: 'related', personsWords: 'mark related' })
          })
        )
      )

      const dismissRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/dismiss', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ personsWords: 'dismiss it' })
          })
        )
      )

      expect(acceptRes.status).toBe(403)
      expect(dismissRes.status).toBe(403)
      expect(seen).toEqual([])
    })
  )

  it.effect('allows delegated_agent with agent_auth and valid personsWords on accept and dismiss', () =>
    Effect.gen(function* () {
      const { app, seen } = yield* makeTestApp({
        actorType: 'delegated_agent',
        actorId: 'agent-own-1',
        delegatedByUserId: 'user-1',
        toolName: 'claude-code',
        credentialType: 'agent_auth'
      })

      const acceptRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/accept', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ kind: 'duplicate', personsWords: 'mark it as duplicate' })
          })
        )
      )

      const dismissRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/dismiss', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ personsWords: 'not the same task' })
          })
        )
      )

      expect(acceptRes.status).toBe(200)
      expect(dismissRes.status).toBe(200)
      expect(seen).toEqual([
        { action: 'accept', inStep: undefined },
        { action: 'dismiss', inStep: undefined }
      ])
    })
  )
})
