import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Stdio from 'effect/Stdio'
import * as Stream from 'effect/Stream'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const fakeApi = () => {
  const requests: Array<{ readonly url: string; readonly protocol: string | null }> = []

  const routes = new Map<string, () => Response>([
    [
      '/v1/workspaces/workspace-1/teams',
      () =>
        Response.json({ items: [{ id: 'team-1', key: 'PLATFORM', name: 'Platform', memberCount: 1, isMember: true }] })
    ],
    [
      '/v1/workspaces/workspace-1/secrets',
      () =>
        Response.json({
          items: [
            {
              name: 'GRAFANA_TOKEN',
              scope: 'team',
              teamId: 'team-1',
              hosts: [],
              setByActorType: 'human',
              setByActorId: 'user-1',
              setAt: '2026-10-13T00:00:00.000Z'
            }
          ]
        })
    ]
  ])

  const fetch = fakeFetch((url, init) => {
    requests.push({ url, protocol: new Headers(init?.headers).get('x-kitman-rpc-protocol') })

    return routes.get(new URL(url).pathname)?.() ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  Effect.gen(function* () {
    yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
    yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })

    return yield* runEffect([...args, '--api-url', apiUrl]).pipe(
      withFetch(fetch),
      Effect.provide(Stdio.layerTest({ stdin: Stream.encodeText(Stream.make('')) }))
    )
  })

describe('--team', () => {
  it.live("lists a Team's Secrets, sending the client protocol on every call", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        yield* kitman(['secret', 'list', '--team', 'platform'], api.fetch)

        expect(api.requests).toEqual([
          { url: `${apiUrl}/v1/workspaces/workspace-1/teams`, protocol: '5' },
          { url: `${apiUrl}/v1/workspaces/workspace-1/secrets?teamId=team-1`, protocol: '5' }
        ])
        expect(yield* logged).toContain('GRAFANA_TOKEN  team team-1')
      })
    )
  )

  it.live('refuses --project as an unknown option', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        expect(yield* failureMessage(kitman(['secret', 'list', '--project', 'platform'], api.fetch))).toContain(
          'Unknown option: --project'
        )
        expect(api.requests).toEqual([])
      })
    )
  )
})
