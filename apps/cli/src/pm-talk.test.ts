import { describe, expect, it } from '@effect/vitest'
import type { JsonObject } from '@kitman/core/runtime-type'
import type * as BunServicesLayer from '@effect/platform-bun/BunServices'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import type * as Scope from 'effect/Scope'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { HarnessSessionLauncher, type HarnessSession } from './converse-attach'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, makeDir, withFetch, writeText } from './test-support'

const apiUrl = 'https://api.kitman.test'

const base = '/v1/workspaces/workspace-1'

type Recorded = { readonly method: string; readonly path: string; readonly body?: JsonObject }

/** A Kitman API with one Vision and one Mission, whose talk-to-pm Run waits on its conversation. */
const fakeApi = (missionName = 'Launch') => {
  const requests: Recorded[] = []

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const path = new URL(url).pathname
    const body = jsonBody(init)

    requests.push({ method, path, ...(body === undefined ? undefined : { body }) })

    switch (`${method} ${path}`) {
      case `GET ${base}/visions`:
        return Response.json({ items: [{ id: 'vision-1', name: 'Growth' }] })
      case `GET ${base}/missions`:
        return Response.json({ items: [{ id: 'mission-1', name: missionName }] })
      case 'POST /v1/runs/start':
        return Response.json({ run: { id: 'run-talk' }, inferred: {} })
      case 'GET /v1/runs/run-talk/overview':
        return Response.json({ run: { id: 'run-talk', status: 'running', waiting: [{ kind: 'conversation' }] } })
      case 'GET /v1/runs/run-talk/conversation':
        return Response.json({
          runId: 'run-talk',
          step: 'talk',
          prompt: 'You talk with a person about the Vision Growth',
          agent: { id: 'pm', role: 'pm', skills: [] },
          output: { type: 'object' },
          attached: false
        })
      case 'POST /v1/runs/run-talk/conversation/claim':
        return Response.json({
          lease: 'lease-1',
          epoch: 1,
          expiresAt: '2099-01-01T00:00:00.000Z',
          credential: 'kcv1.session-1'
        })
      case 'POST /v1/runs/conversation/complete':
        return Response.json({ runId: 'run-talk', step: 'talk', ended: true })
      case `GET ${base}/kit-chain`:
        return Response.json({ kits: [], skipped: [] })
      default:
        return new Response('not found', { status: 404 })
    }
  })

  return { fetch, requests }
}

/** A machine with Claude Code installed and logged in, where the person is logged in to Kitman. */
const machine = <A, E>(body: () => Effect.Effect<A, E, BunServicesLayer.BunServices | Scope.Scope>) =>
  cliTest(root =>
    Effect.gen(function* () {
      yield* makeDir(`${root}/bin`)
      yield* writeText(`${root}/bin/claude`, '')

      return yield* Effect.gen(function* () {
        yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })

        return yield* body()
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            HOME: root,
            XDG_CONFIG_HOME: root,
            PATH: `${root}/bin`,
            ANTHROPIC_API_KEY: 'sk-ant-test'
          })
        )
      )
    })
  )

const kitman = (args: readonly string[], api: ReturnType<typeof fakeApi>, sessions: HarnessSession[]) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(
    withFetch(api.fetch),
    Effect.provideService(HarnessSessionLauncher, session => Effect.sync(() => void sessions.push(session)))
  )

describe('kitman pm <vision|mission>', () => {
  it.live('starts talk-to-pm for the named Vision and attaches this terminal to its conversation', () =>
    machine(() =>
      Effect.gen(function* () {
        const api = fakeApi()
        const sessions: HarnessSession[] = []

        yield* kitman(['pm', 'Growth'], api, sessions)

        expect(api.requests.find(request => request.path === '/v1/runs/start')?.body).toEqual(
          expect.objectContaining({ workspaceId: 'workspace-1', loop: 'talk-to-pm', input: { visionId: 'vision-1' } })
        )
        expect(api.requests.some(request => request.path === '/v1/runs/run-talk/conversation/claim')).toBe(true)
        expect(sessions).toHaveLength(1)
        expect(sessions[0]?.env.KITMAN_CONVERSE_CREDENTIAL).toBe('kcv1.session-1')

        const printed = yield* logged

        expect(printed).toContain('Started Run run-talk to talk to the PM of Vision Growth')
        expect(printed).toContain("Attached to Run run-talk's talk")
      })
    )
  )

  it.live('starts talk-to-pm for a Mission with its missionId', () =>
    machine(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        yield* kitman(['pm', 'mission-1'], api, [])

        expect(api.requests.find(request => request.path === '/v1/runs/start')?.body).toEqual(
          expect.objectContaining({ loop: 'talk-to-pm', input: { missionId: 'mission-1' } })
        )
      })
    )
  )

  it.live('talks to a Mission named like a subcommand when no subject follows it', () =>
    machine(() =>
      Effect.gen(function* () {
        const api = fakeApi('show')

        yield* kitman(['pm', 'show'], api, [])

        expect(api.requests.find(request => request.path === '/v1/runs/start')?.body).toEqual(
          expect.objectContaining({ loop: 'talk-to-pm', input: { missionId: 'mission-1' } })
        )
      })
    )
  )

  it.live('refuses a talk given another argument or a --cursor, starting no Run', () =>
    machine(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        expect(yield* failureMessage(kitman(['pm', 'Growth', 'extra'], api, []))).toContain(
          'Use kitman pm <vision|mission>'
        )
        expect(yield* failureMessage(kitman(['pm', 'Growth', '--cursor', 'c-1'], api, []))).toContain(
          'Use kitman pm <vision|mission>'
        )
        expect(api.requests).toEqual([])
      })
    )
  )

  it.live('reports a subject that does not exist, starting no Run', () =>
    machine(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        expect(yield* failureMessage(kitman(['pm', 'Nothing'], api, []))).toBe('No Vision or Mission named Nothing')
        expect(api.requests.some(request => request.path === '/v1/runs/start')).toBe(false)
      })
    )
  )
})
