import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { KitBuilder, runEffect } from './commands'
import { writeUserConfig } from './config'
import { CliError } from './errors'
import { Git } from './repo-binding-setup'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const digest = 'b'.repeat(64)

const run = (status: string) => ({
  id: 'run-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  loopId: 'loop-1',
  resourceVersion: 1,
  status,
  trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: '2026-10-13T00:00:00.000Z' },
  state: { stepStates: [], resultMetadata: {} },
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z'
})

const question = {
  id: 'question-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'mood',
  waitId: 'question-1',
  prompt: 'How are you?',
  options: ['good', 'tired'],
  optionDescriptions: { tired: 'Stops for the day.' },
  recommended: 'good',
  recommendationReason: 'The work is going well.',
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
  status: 'open',
  createdAt: '2026-10-13T00:00:00.000Z',
  updatedAt: '2026-10-13T00:00:00.000Z'
}

type Recorded = { readonly method: string; readonly path: string; readonly search: string; readonly body?: unknown }

/** A fake API; `waits` answers each wait on the Run in turn. */
const fakeApi = (input: { readonly devVersion: () => Response; readonly waits: readonly unknown[] }) => {
  const requests: Recorded[] = []
  const waits = [...input.waits]

  const routes = new Map([
    [`PUT /v1/workspaces/workspace-1/kit-bundles/${digest}`, () => Response.json({ digest })],
    ['POST /v1/workspaces/workspace-1/kits/dev', input.devVersion],
    ['POST /v1/runs/start', () => Response.json({ run: run('running'), inferred: { trackerKeys: [] } })],
    ['GET /v1/runs/run-1/wait', () => Response.json(waits.shift())]
  ])

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const { pathname, search } = new URL(url)
    const body = jsonBody(init)
    requests.push({ method, path: pathname, search, ...(body === undefined ? undefined : { body }) })

    return routes.get(`${method} ${pathname}`)?.() ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const devVersion = () => Response.json({ id: 'dev-1', digest, loops: ['hello'] })

const dirtyBuild = () =>
  Effect.succeed({
    name: '@acme/loops',
    version: '0.0.0',
    bundle: new TextEncoder().encode('working tree'),
    digest,
    declarations: { loops: [], agents: {} },
    setupArchives: [],
    overrides: [],
    protocolVersion: 1,
    provenance: { commit: 'head', clean: false }
  })

const gitOutput = new Map([
  ['remote get-url origin', 'git@gitlab.com:acme/platform.git'],
  ['branch --show-current', 'feature']
])

const git = (args: readonly string[]) => {
  const output = gitOutput.get(args.join(' '))

  return output === undefined
    ? Effect.fail(new CliError({ message: `git ${args.join(' ')} failed` }))
    : Effect.succeed(output)
}

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  Effect.gen(function* () {
    yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
    yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })

    return yield* runEffect([...args, '--api-url', apiUrl]).pipe(
      withFetch(fetch),
      Effect.provideService(KitBuilder, dirtyBuild),
      Effect.provideService(Git, git)
    )
  })

describe('kitman dev', () => {
  it.live('runs a build of the dirty working tree as a dev version and follows the Run until it settles', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi({
          devVersion,
          waits: [
            { reason: 'timeout', run: run('running'), questions: [] },
            { reason: 'question', run: run('running'), questions: [question] },
            { reason: 'completed', run: run('completed'), questions: [] }
          ]
        })

        yield* kitman(['dev', 'hello', 'say', 'hi', '--input', '{"name":"Ada"}', '--team', 'team-1'], api.fetch)

        expect(api.requests.slice(0, 3)).toEqual([
          {
            method: 'PUT',
            path: `/v1/workspaces/workspace-1/kit-bundles/${digest}`,
            search: '',
            body: { bundle: btoa('working tree') }
          },
          {
            method: 'POST',
            path: '/v1/workspaces/workspace-1/kits/dev',
            search: '',
            body: {
              digest,
              declarations: { loops: [], agents: {} },
              protocolVersion: 1,
              provenance: { commit: 'head', clean: false }
            }
          },
          {
            method: 'POST',
            path: '/v1/runs/start',
            search: '',
            body: {
              workspaceId: 'workspace-1',
              loop: 'hello',
              words: 'say hi',
              input: { name: 'Ada' },
              context: { teamId: 'team-1', remoteUrl: 'git@gitlab.com:acme/platform.git', branch: 'feature' },
              devVersionId: 'dev-1'
            }
          }
        ])
        expect(api.requests.slice(3).map(request => `${request.path}${request.search}`)).toEqual([
          '/v1/runs/run-1/wait?until=attention',
          '/v1/runs/run-1/wait?until=attention',
          '/v1/runs/run-1/wait?until=finished'
        ])
        expect(yield* logged).toBe(
          [
            'Built @acme/loops from the working tree (uncommitted changes included) as dev version dev-1',
            'Started Run run-1 of hello on your personal Runner',
            'Question mood:',
            '  How are you?',
            '  1) good  (recommended)',
            '     Why: The work is going well.',
            '  2) tired',
            '     Stops for the day.',
            '  Answer it with kitman run answer run-1 <answer>',
            'Run run-1: completed'
          ].join('\n')
        )
      })
    )
  )

  it.live('says so and starts nothing without a personal Runner', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi({
          devVersion: () =>
            Response.json(
              {
                error: {
                  code: 'personal_runner_missing',
                  message:
                    'A dev version runs only on your personal Runner, and you have none in this Workspace; start one with kitman runner start'
                }
              },
              { status: 400 }
            ),
          waits: []
        })

        expect(yield* failureMessage(kitman(['dev', 'hello'], api.fetch))).toContain(
          'A dev version runs only on your personal Runner'
        )
        expect(api.requests.map(request => request.path)).not.toContain('/v1/runs/start')
      })
    )
  )

  it.live('fails when the Run fails', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi({ devVersion, waits: [{ reason: 'failed', run: run('failed'), questions: [] }] })

        expect(yield* failureMessage(kitman(['dev', 'hello'], api.fetch))).toBe('Run run-1 failed')
      })
    )
  )
})
