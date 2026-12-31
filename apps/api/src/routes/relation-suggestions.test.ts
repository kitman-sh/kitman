import { describe, expect, it } from '@effect/vitest'
import { RelationSuggestionsService, type RelationSuggestionActor } from '@kitman/application'
import type { RelationSuggestionList, RelationSuggestionRecord } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { publicOperationDescriptors } from '@kitman-sh/sdk/operations'
import { Effect, Layer, Match } from 'effect'
import { Elysia } from 'elysia'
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

  it.effect('serves GET /suggestions, POST /accept, and POST /dismiss and maps autonomous Step actors', () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly action: string; readonly inStep?: boolean | undefined }> = []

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
        createdAt: '2026-12-31T21:00:00.000Z',
        updatedAt: '2026-12-31T21:00:00.000Z'
      }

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
            seen.push({ action: 'accept', inStep: inStepOf(input.actor) })

            return Effect.succeed({
              suggestion: { ...sampleRecord, state: 'accepted' },
              relation: { id: 'rel-1', kind: input.kind, taskId: 'task-1', relatedTaskId: 'task-2' }
            })
          },
          dismiss: input => {
            seen.push({ action: 'dismiss', inStep: inStepOf(input.actor) })

            return Effect.succeed(sampleRecord)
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
          actor: { actorType: 'human' as const, actorId: 'user-1', userId: 'user-1' },
          run: (effect: Effect.Effect<unknown, Error, RelationSuggestionsService | WorkspaceAccessService>) =>
            runWithLayer(effect)
        }))
        .use(RelationSuggestionRoutes)

      const listRes = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions'))
      )

      expect(listRes.status).toBe(200)

      const acceptRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/accept', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ kind: 'duplicate' })
          })
        )
      )

      expect(acceptRes.status).toBe(200)

      const dismissRes = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/tasks/ENG-1/suggestions/ENG-2/dismiss', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({})
          })
        )
      )

      expect(dismissRes.status).toBe(200)
      expect(seen).toEqual([
        { action: 'list' },
        { action: 'accept', inStep: undefined },
        { action: 'dismiss', inStep: undefined }
      ])
    })
  )
})
