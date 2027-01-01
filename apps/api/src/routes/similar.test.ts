import { describe, expect, it } from '@effect/vitest'
import { ApplicationError, ApplicationNotFoundError, SimilarService } from '@kitman/application'
import { SimilarClickResult, SimilarResult } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { KitmanClient, publicOperationDescriptors } from '@kitman-sh/sdk'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { generatedCodeModeRoutes } from '../auth/code-mode-routes.generated'
import { converseRefusal } from '../auth/converse-grants'
import { HttpError } from '../http-error'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { SimilarRoutes } from './similar'

const decodeResult = Schema.decodeUnknownEffect(SimilarResult)

const decodeClickResult = Schema.decodeUnknownEffect(SimilarClickResult)

const humanActor: ActorContext = {
  actorType: 'human',
  actorId: 'user-1',
  userId: 'user-1'
}

const makeApp = (
  find: SimilarService['Service']['find'],
  actor: ActorContext = humanActor,
  recordClick: SimilarService['Service']['recordClick'] = () => Effect.die('recordClick not stubbed')
) =>
  new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof HttpError) {
        set.status = error.status

        return { error: error.code, message: error.message }
      }

      throw error
    })
    .derive(() => ({
      actor,
      run: <A, E>(effect: Effect.Effect<A, E, SimilarService | WorkspaceAccessService>) =>
        Effect.runPromise(
          effect.pipe(
            Effect.provideService(SimilarService, { find, recordClick }),
            Effect.provideService(WorkspaceAccessService, {
              requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
            })
          )
        )
    }))
    .use(SimilarRoutes)

describe('SimilarRoutes and SDK / Code Mode contract (AC #9)', () => {
  it.effect('serves POST /workspaces/:workspaceId/similar and returns SimilarResult with no score/distance', () =>
    Effect.gen(function* () {
      let seenActor: unknown
      let seenWorkspaceId: string | undefined

      const app = makeApp(input => {
        seenActor = input.actor
        seenWorkspaceId = input.workspaceId

        return Effect.succeed<SimilarResult>({
          items: [
            {
              kind: 'task',
              id: 'task-2',
              title: 'Retry transient timeouts',
              owner: { kind: 'team', teamId: 'team-1' },
              link: '/work/tasks/ENG-2',
              matchedBy: 'both',
              rank: 1
            }
          ],
          mode: 'hybrid',
          pageInfo: { limit: 24, hasNextPage: false }
        })
      })

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/similar', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              scope: 'workspace',
              to: { kind: 'task', id: 'task-1' },
              kinds: ['task']
            })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(seenWorkspaceId).toBe('ws-1')
      expect(seenActor).toEqual({ actorType: 'human', actorId: 'user-1' })

      const body = yield* decodeResult(yield* Effect.promise(() => response.json()))

      expect(body.mode).toBe('hybrid')
      expect(body.items[0]).not.toHaveProperty('score')
      expect(body.items[0]).not.toHaveProperty('distance')
    })
  )

  it.effect('maps ApplicationError codes to 404, 403, 400, and 409 cursor_expired', () =>
    Effect.gen(function* () {
      const cases: readonly (readonly [Error, number, string])[] = [
        [new ApplicationNotFoundError('Not found'), 404, 'not_found'],
        [new ApplicationError('forbidden', 'Workspace membership required'), 403, 'forbidden'],
        [new ApplicationError('invalid_cursor', 'Bad cursor'), 400, 'bad_request'],
        [new ApplicationError('cursor_expired', 'Embedder changed'), 409, 'cursor_expired']
      ]

      for (const [error, status, code] of cases) {
        const app = makeApp(() => Effect.fail(error))

        const response = yield* Effect.promise(() =>
          app.handle(
            new Request('http://localhost/workspaces/ws-1/similar', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync({
                scope: 'workspace',
                to: { text: 'hello' },
                kinds: ['task']
              })
            })
          )
        )

        expect(response.status).toBe(status)
        expect(yield* Effect.promise(() => response.json())).toMatchObject({ error: code })
      }
    })
  )

  it.effect(
    'exposes similar in KitmanClient, namespace, Code Mode routes, and converse postReads without score/distance',
    () =>
      Effect.gen(function* () {
        const descriptor = publicOperationDescriptors.find(item => item.name === 'findSimilar')

        expect(descriptor).toBeDefined()
        expect(descriptor?.namespacePath).toEqual(['similar', 'find'])
        expect(descriptor?.readOnly).toBe(true)
        expect(descriptor?.idempotent).toBe(true)
        expect(generatedCodeModeRoutes['POST /v1/workspaces/{}/similar']).toEqual({
          operation: 'similar.find',
          readOnly: true
        })

        const outputSchemaJson = encodeJsonStringSync(descriptor?.outputSchema ?? {})

        expect(outputSchemaJson).not.toContain('"score"')
        expect(outputSchemaJson).not.toContain('"distance"')

        expect(
          converseRefusal(
            { runId: 'run-1', step: 's1', lease: 'l1', grants: [] },
            {
              method: 'POST',
              route: '/v1/workspaces/:workspaceId/similar',
              pathname: '/v1/workspaces/ws-1/similar',
              body: undefined
            }
          )
        ).toBeUndefined()

        const captured: { url: string; method: string; body: string }[] = []

        const client = new KitmanClient({
          baseUrl: 'https://api.kitman.test',
          fetch: (input, init) => {
            const url = input instanceof Request ? input.url : input instanceof URL ? input.toString() : input

            captured.push({
              url,
              method: init?.method ?? 'GET',
              body: RuntimeType.isString(init?.body) ? init.body : ''
            })

            return Promise.resolve(
              new Response(
                encodeJsonStringSync({
                  items: [],
                  mode: 'lexical_only',
                  lexicalReason: 'no_embedder',
                  pageInfo: { limit: 10, hasNextPage: false }
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              )
            )
          }
        })

        const res = yield* Effect.promise(() =>
          client.similar.find('ws-1', {
            scope: 'workspace',
            to: { text: 'timeouts' },
            kinds: ['task', 'memory', 'decision', 'run_output', 'review_finding'],
            limit: 10
          })
        )

        const flatRes = yield* Effect.promise(() =>
          client.findSimilar('ws-1', {
            scope: 'workspace',
            to: { text: 'timeouts' },
            kinds: ['task', 'memory', 'decision', 'run_output', 'review_finding'],
            limit: 10
          })
        )

        expect(res).toMatchObject({ mode: 'lexical_only', lexicalReason: 'no_embedder' })
        expect(flatRes).toEqual(res)
        expect(captured).toHaveLength(2)
        expect(captured[0]?.url).toBe('https://api.kitman.test/v1/workspaces/ws-1/similar')
        expect(captured[0]?.method).toBe('POST')
      })
  )

  it.effect('serves POST /workspaces/:workspaceId/similar/clicks and enforces 403/404 mapping and SDK parity', () =>
    Effect.gen(function* () {
      const descriptor = publicOperationDescriptors.find(item => item.name === 'recordSimilarClick')

      expect(descriptor).toBeDefined()
      expect(descriptor?.namespacePath).toEqual(['similar', 'recordClick'])
      expect(descriptor?.readOnly).toBeFalsy()
      expect(descriptor?.idempotent).toBe(true)
      expect(generatedCodeModeRoutes['POST /v1/workspaces/{}/similar/clicks']).toEqual({
        operation: 'similar.recordClick',
        readOnly: false
      })

      let seenClick: unknown

      const app = makeApp(
        () => Effect.die('find unused'),
        humanActor,
        input => {
          seenClick = input

          return Effect.succeed<SimilarClickResult>({
            click: {
              id: 'click-1',
              workspaceId: input.workspaceId,
              impressionId: input.impressionId,
              actorType: input.actor.actorType,
              actorId: input.actor.actorId,
              refKind: input.ref.kind,
              refId: input.ref.id,
              rank: input.rank,
              createdAt: '2026-12-31T22:00:00.000Z'
            },
            recorded: true
          })
        }
      )

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/workspaces/ws-1/similar/clicks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              impressionId: 'imp-1',
              ref: { kind: 'task', id: 'task-2' },
              rank: 1
            })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(seenClick).toEqual({
        workspaceId: 'ws-1',
        actor: { actorType: 'human', actorId: 'user-1' },
        impressionId: 'imp-1',
        ref: { kind: 'task', id: 'task-2' },
        rank: 1
      })

      const body = yield* decodeClickResult(yield* Effect.promise(() => response.json()))

      expect(body.recorded).toBe(true)
      expect(body.click.impressionId).toBe('imp-1')

      for (const [err, expectedStatus, expectedCode] of [
        [new ApplicationError('forbidden', 'Wrong actor'), 403, 'forbidden'],
        [new ApplicationNotFoundError('Impression not found'), 404, 'not_found']
      ] as const) {
        const errApp = makeApp(
          () => Effect.die('unused'),
          humanActor,
          () => Effect.fail(err)
        )

        const errRes = yield* Effect.promise(() =>
          errApp.handle(
            new Request('http://localhost/workspaces/ws-1/similar/clicks', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync({
                impressionId: 'imp-1',
                ref: { kind: 'task', id: 'task-2' },
                rank: 1
              })
            })
          )
        )

        expect(errRes.status).toBe(expectedStatus)
        expect(yield* Effect.promise(() => errRes.json())).toMatchObject({ error: expectedCode })
      }
    })
  )
})
