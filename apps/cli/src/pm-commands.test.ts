import { describe, expect, it } from '@effect/vitest'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const base = '/v1/workspaces/workspace-1'

type Recorded = { readonly method: string; readonly path: string; readonly body?: JsonObject }

const fakeApi = () => {
  const requests: Recorded[] = []

  const routes = new Map([
    [`GET ${base}/visions`, () => Response.json({ items: [{ id: 'vision-1', name: 'Growth' }] })],
    [`GET ${base}/missions`, () => Response.json({ items: [{ id: 'mission-1', name: 'Launch' }] })],
    [`POST ${base}/visions/vision-1/pm`, () => Response.json({ runId: 'run-pm-1', status: 'pending' })],
    [`DELETE ${base}/visions/vision-1/pm`, () => Response.json({ runId: 'run-pm-1', status: 'canceled' })],
    [`POST ${base}/missions/mission-1/pm`, () => Response.json({ runId: 'run-pm-2', status: 'pending' })],
    [`DELETE ${base}/missions/mission-1/pm`, () => Response.json({ runId: 'run-pm-2', status: 'canceled' })]
  ])

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const path = new URL(url).pathname
    const body = jsonBody(init)

    requests.push({ method, path, ...(body === undefined ? undefined : { body }) })

    return routes.get(`${method} ${path}`)?.() ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

describe('kitman pm', () => {
  it.live("turns a Vision's PM on with an idempotency key, and off", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        yield* kitman(['pm', 'on', 'growth'], api.fetch)

        const started = api.requests.find(request => request.method === 'POST')

        expect(started).toEqual({
          method: 'POST',
          path: `${base}/visions/vision-1/pm`,
          body: { idempotencyKey: expect.any(String) }
        })
        expect(yield* logged).toContain('PM on for Vision Growth: Run run-pm-1')

        yield* kitman(['pm', 'off', 'Growth'], api.fetch)

        expect(api.requests.at(-1)).toEqual({ method: 'DELETE', path: `${base}/visions/vision-1/pm` })
        expect(yield* logged).toContain('PM off for Vision Growth: Run run-pm-1 canceled')
      })
    )
  )

  it.live("turns a standalone Mission's PM on and off", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi()

        yield* kitman(['pm', 'on', 'Launch'], api.fetch)
        yield* kitman(['pm', 'off', 'mission-1'], api.fetch)

        expect(
          api.requests.filter(request => request.method !== 'GET').map(request => `${request.method} ${request.path}`)
        ).toEqual([`POST ${base}/missions/mission-1/pm`, `DELETE ${base}/missions/mission-1/pm`])
      })
    )
  )

  it.live('refuses a name no Vision or Mission has', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        expect(yield* failureMessage(kitman(['pm', 'on', 'Nothing'], fakeApi().fetch))).toBe(
          'No Vision or Mission named Nothing'
        )
      })
    )
  )
})
