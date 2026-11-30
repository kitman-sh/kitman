import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

type Recorded = { readonly method: string; readonly url: string; readonly body?: unknown }

const kept = {
  resource: 'stage',
  runId: 'run-1',
  loopId: 'release',
  runStatus: 'failed',
  claimedAt: '2026-11-02T10:00:00.000Z',
  keptAt: '2026-11-02T10:05:00.000Z',
  keptReason: 'Smoke test failed after deploy',
  waiting: ['run-2']
}

const held = {
  resource: 'merge:repo-1:main',
  heldBy: {
    actorType: 'human',
    actorId: 'user-1',
    name: 'Ada',
    reason: '0.14.0-rc.1 is cut',
    heldAt: '2026-11-22T09:00:00.000Z',
    letThrough: ['cr-7']
  },
  waiting: ['run-3']
}

const fakeApi = () => {
  const requests: Recorded[] = []

  const routes = new Map<string, () => Response>([
    ['GET /v1/workspaces/workspace-1/claims', () => Response.json({ items: [kept, held] })],
    ['POST /v1/workspaces/workspace-1/claims/stage/release', () => Response.json({ released: 'stage' })],
    [
      'POST /v1/workspaces/workspace-1/claims/merge%3Arepo-1%3Amain/hold',
      () => Response.json({ held: 'merge:repo-1:main' })
    ],
    ['GET /v1/change-requests/cr-7', () => Response.json({ id: 'cr-7', title: 'Fix the rc' })],
    [
      'POST /v1/change-requests/cr-7/merge-through',
      () => Response.json({ resource: 'merge:repo-1:main', changeRequestId: 'cr-7' })
    ]
  ])

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const body = jsonBody(init)
    requests.push({ method, url, ...(body === undefined ? undefined : { body }) })

    return routes.get(`${method} ${new URL(url).pathname}`)?.() ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

describe('kitman claim', () => {
  it.live('lists held resources with why one was kept, and releases one with a reason', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(['claim', 'list'], api.fetch)
        yield* kitman(['claim', 'release', 'stage', '--reason', 'Rolled back by hand'], api.fetch)

        expect(api.requests).toEqual([
          { method: 'GET', url: `${apiUrl}/v1/workspaces/workspace-1/claims` },
          {
            method: 'POST',
            url: `${apiUrl}/v1/workspaces/workspace-1/claims/stage/release`,
            body: { reason: 'Rolled back by hand' }
          }
        ])

        const output = yield* logged

        expect(output).toContain(
          'stage  Run run-1 (release, failed)  kept since 2026-11-02T10:05:00.000Z: Smoke test failed after deploy  1 waiting'
        )
        expect(output).toContain('Released stage')
        expect(output).toContain(
          'merge:repo-1:main  held by Ada since 2026-11-22T09:00:00.000Z: 0.14.0-rc.1 is cut, letting through cr-7  1 waiting'
        )
      })
    )
  )

  it.live('holds a resource with a reason, and lets one ChangeRequest through a held merge turn', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(['claim', 'hold', 'merge:repo-1:main', '--reason', '0.14.0-rc.1 is cut'], api.fetch)
        yield* kitman(['cr', 'merge-through', 'cr-7'], api.fetch)

        expect(api.requests).toEqual([
          {
            method: 'POST',
            url: `${apiUrl}/v1/workspaces/workspace-1/claims/merge%3Arepo-1%3Amain/hold`,
            body: { reason: '0.14.0-rc.1 is cut' }
          },
          { method: 'GET', url: `${apiUrl}/v1/change-requests/cr-7` },
          { method: 'POST', url: `${apiUrl}/v1/change-requests/cr-7/merge-through` }
        ])

        const output = yield* logged

        expect(output).toContain('Holding merge:repo-1:main: no Run gets it until you let it go')
        expect(output).toContain('Letting Fix the rc through merge:repo-1:main')
        expect(yield* failureMessage(kitman(['claim', 'hold', 'merge:repo-1:main'], api.fetch))).toBe(
          'Give your reason for holding it with --reason <text>'
        )
      })
    )
  )

  it.live('refuses a release without a reason', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        expect(yield* failureMessage(kitman(['claim', 'release', 'stage'], api.fetch))).toBe(
          'Give your reason for letting it go with --reason <text>'
        )
        expect(api.requests).toEqual([])
      })
    )
  )
})
