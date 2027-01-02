import { describe, expect, it } from '@effect/vitest'
import {
  TaskClassifierTagsResponse,
  type ClassifierCorrectionResult,
  type TaskClassifierTagsResponse as TaskClassifierTagsView
} from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, fakeFetch, logged, loggedLines, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

const decodeTags = Schema.decodeUnknownEffect(TaskClassifierTagsResponse)

const isCorrectionBody = (
  value: RuntimeType.JsonValue | undefined
): value is { readonly classifier: string; readonly tags: string[] | null } =>
  RuntimeType.isJsonObject(value) &&
  RuntimeType.isString(value.classifier) &&
  (value.tags === null || (Array.isArray(value.tags) && value.tags.every(RuntimeType.isString)))

describe('kitman classifier tags / correct (KIT-830)', () => {
  it.live('round-trips a correction and clear with tags readback', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        let activeTags: string[] | null = null
        let revision = 0
        const calls: Array<{ readonly method: string; readonly path: string; readonly body?: unknown }> = []

        const buildTags = (): TaskClassifierTagsView => ({
          workspaceId: 'workspace-1',
          taskId: 'task-1',
          teamId: 'team-1',
          canCorrect: true,
          items: [
            {
              classifier: {
                id: 'clf-area',
                owner: { workspaceId: 'workspace-1' },
                name: 'area',
                description: 'Engineering area',
                cardinality: 'one',
                tags: [
                  { name: 'frontend', description: 'Web UI' },
                  { name: 'design', description: 'Design' }
                ],
                stages: [{ kind: 'human' }],
                revision: 1
              },
              ...(activeTags === null ? undefined : { stage: 'human' as const }),
              tags: activeTags === null ? 'unknown' : activeTags,
              reasons: [],
              human: {
                source: activeTags === null ? 'none' : 'correction',
                tags: activeTags === null ? 'unknown' : activeTags,
                outdated: false,
                reasons: []
              },
              ...(activeTags === null
                ? undefined
                : {
                    correction: {
                      taskId: 'task-1',
                      classifierId: 'clf-area',
                      classifierRevision: 1,
                      revision,
                      tags: activeTags,
                      by: 'user-1',
                      at: '2027-01-01T00:00:00.000Z',
                      outdated: false
                    }
                  })
            }
          ]
        })

        const fetch = fakeFetch((url, init) => {
          const parsed = new URL(url)
          const method = init?.method ?? 'GET'

          if (parsed.pathname === '/v1/workspaces/workspace-1/tasks/PLA-1/tags' && method === 'POST') {
            const rawBody = RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : undefined

            if (!isCorrectionBody(rawBody)) {
              return Response.json({ error: { code: 'bad_request', message: 'Invalid body' } }, { status: 400 })
            }

            const body = rawBody

            calls.push({ method, path: parsed.pathname, body })
            revision += 1
            activeTags = body.tags === null ? null : [...body.tags]

            const result: ClassifierCorrectionResult = {
              taskId: 'task-1',
              classifierId: 'clf-area',
              classifierName: body.classifier,
              classifierRevision: 1,
              revision,
              tags: activeTags,
              by: 'user-1',
              at: '2027-01-01T00:00:00.000Z'
            }

            return Response.json(result)
          }

          calls.push({ method, path: parsed.pathname })

          if (parsed.pathname === '/v1/workspaces/workspace-1/tasks/PLA-1/tags' && method === 'GET') {
            return Response.json(buildTags())
          }

          return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 })
        })

        // Set correction.
        yield* kitman(['classifier', 'correct', 'PLA-1', 'area=design'], fetch)
        expect((yield* loggedLines).at(-1)).toContain('Corrected area=design on task-1')

        // Read tags back (human output + JSON).
        yield* kitman(['classifier', 'tags', 'PLA-1'], fetch)
        expect(yield* logged).toContain('area (rev 1): design via human')

        yield* kitman(['classifier', 'tags', 'PLA-1', '--json'], fetch)
        const readJson = yield* decodeTags(decodeJsonStringSync((yield* loggedLines).at(-1) ?? '{}'))

        expect(readJson.items[0]?.tags).toEqual(['design'])
        expect(readJson.items[0]?.stage).toBe('human')

        // Clear correction.
        yield* kitman(['classifier', 'correct', 'PLA-1', 'area', '--clear'], fetch)
        expect((yield* loggedLines).at(-1)).toContain('Cleared area correction on task-1')

        yield* kitman(['classifier', 'tags', 'PLA-1', '--json'], fetch)
        const clearedJson = yield* decodeTags(decodeJsonStringSync((yield* loggedLines).at(-1) ?? '{}'))

        expect(clearedJson.items[0]?.tags).toBe('unknown')

        expect(calls.map(call => ({ method: call.method, path: call.path, body: call.body }))).toEqual([
          {
            method: 'POST',
            path: '/v1/workspaces/workspace-1/tasks/PLA-1/tags',
            body: { classifier: 'area', tags: ['design'] }
          },
          { method: 'GET', path: '/v1/workspaces/workspace-1/tasks/PLA-1/tags', body: undefined },
          { method: 'GET', path: '/v1/workspaces/workspace-1/tasks/PLA-1/tags', body: undefined },
          {
            method: 'POST',
            path: '/v1/workspaces/workspace-1/tasks/PLA-1/tags',
            body: { classifier: 'area', tags: null }
          },
          { method: 'GET', path: '/v1/workspaces/workspace-1/tasks/PLA-1/tags', body: undefined }
        ])
      })
    )
  )

  it.live('rejects empty tag segments and extra positional arguments', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const fetch = fakeFetch(() => {
          throw new Error('should not call API on invalid CLI args')
        })

        for (const badSpec of ['area=a,,b', 'area=,a', 'area=a,']) {
          const err = yield* kitman(['classifier', 'correct', 'PLA-1', badSpec], fetch).pipe(Effect.flip)

          expect(err.message).toContain('Empty tag segment')
        }

        const extraCorrectArg = yield* kitman(['classifier', 'correct', 'PLA-1', 'area=design', 'extra'], fetch).pipe(
          Effect.flip
        )

        expect(extraCorrectArg.message).toContain('Usage: kitman classifier correct')

        const extraTagsArg = yield* kitman(['classifier', 'tags', 'PLA-1', 'extra'], fetch).pipe(Effect.flip)

        expect(extraTagsArg.message).toContain('Usage: kitman classifier tags')
      })
    )
  )

  it.live(
    'sends agreementErrorRate and omitted mode from classifier set JSON, and refuses out-of-range rates (KIT-843)',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          yield* loggedIn

          const { mkdtempSync, rmSync, writeFileSync } = yield* Effect.promise(() => import('node:fs'))
          const { tmpdir } = yield* Effect.promise(() => import('node:os'))
          const { join } = yield* Effect.promise(() => import('node:path'))

          const dir = mkdtempSync(join(tmpdir(), 'kitman-clf-cli-'))

          try {
            const validPath = join(dir, 'area.json')
            const invalidPath = join(dir, 'area-bad.json')

            writeFileSync(
              validPath,
              encodeJsonStringSync({
                description: 'Area classifier',
                cardinality: 'one',
                tags: [{ name: 'frontend', description: 'Web UI' }],
                stages: [{ kind: 'human' }, { kind: 'model', inputs: ['task.title'], agreementErrorRate: 0.1 }]
              })
            )

            writeFileSync(
              invalidPath,
              encodeJsonStringSync({
                description: 'Area classifier',
                cardinality: 'one',
                tags: [{ name: 'frontend', description: 'Web UI' }],
                stages: [{ kind: 'human' }, { kind: 'model', inputs: ['task.title'], agreementErrorRate: 1.5 }]
              })
            )

            let sentBody: unknown

            const fetch = fakeFetch((url, init) => {
              const parsed = new URL(url)

              if (parsed.pathname === '/v1/workspaces/workspace-1/classifiers' && (init?.method ?? 'GET') === 'POST') {
                sentBody = RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : undefined

                return Response.json({
                  id: 'clf-1',
                  owner: { workspaceId: 'workspace-1' },
                  name: 'area',
                  description: 'Area classifier',
                  cardinality: 'one',
                  tags: [{ name: 'frontend', description: 'Web UI' }],
                  stages: [
                    { kind: 'human' },
                    { kind: 'model', mode: 'shadow', inputs: ['task.title'], agreementErrorRate: 0.1 }
                  ],
                  revision: 1,
                  createdBy: 'user-1',
                  createdAt: '2027-01-01T00:00:00.000Z',
                  agreementExperimentId: 'exp-agree-1'
                })
              }

              return Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 })
            })

            const badErr = yield* kitman(['classifier', 'set', 'area', '--file', invalidPath], fetch).pipe(Effect.flip)

            expect(badErr.message).toContain('Invalid Classifier definition')

            yield* kitman(['classifier', 'set', 'area', '--file', validPath], fetch)

            expect(sentBody).toEqual({
              name: 'area',
              description: 'Area classifier',
              cardinality: 'one',
              tags: [{ name: 'frontend', description: 'Web UI' }],
              stages: [{ kind: 'human' }, { kind: 'model', inputs: ['task.title'], agreementErrorRate: 0.1 }]
            })

            const output = yield* logged

            expect(output).toContain('model(shadow, agreementErrorRate=0.1)')
            expect(output).toContain('agreementExperiment: exp-agree-1')
          } finally {
            rmSync(dir, { recursive: true, force: true })
          }
        })
      )
  )
})
