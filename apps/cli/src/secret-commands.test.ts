import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Stdio from 'effect/Stdio'
import * as Stream from 'effect/Stream'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

type Recorded = { readonly method: string; readonly url: string; readonly body?: unknown }

const secret = {
  name: 'GRAFANA_TOKEN',
  scope: 'team',
  teamId: 'team-1',
  hosts: ['grafana.example.com'],
  setByActorType: 'human',
  setByActorId: 'user-1',
  setAt: '2026-10-13T00:00:00.000Z'
}

const fakeApi = () => {
  const requests: Recorded[] = []

  const routes = new Map<string, () => Response>([
    [
      'GET /v1/workspaces/workspace-1/teams',
      () =>
        Response.json({ items: [{ id: 'team-1', key: 'PLATFORM', name: 'Platform', memberCount: 1, isMember: true }] })
    ],
    ['GET /v1/workspaces/workspace-1/secrets', () => Response.json({ items: [secret] })],
    ['PUT /v1/workspaces/workspace-1/secrets/GRAFANA_TOKEN', () => Response.json(secret)],
    ['DELETE /v1/workspaces/workspace-1/secrets/GRAFANA_TOKEN', () => Response.json({ removed: 'GRAFANA_TOKEN' })]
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
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1', activeTeamId: 'team-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch, stdin = '') =>
  runEffect([...args, '--api-url', apiUrl]).pipe(
    withFetch(fetch),
    Effect.provide(Stdio.layerTest({ stdin: Stream.encodeText(Stream.make(stdin)) }))
  )

describe('kitman secret', () => {
  it.live("sets a Team's Secret from stdin, lists it without a value and deletes it", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(
          [
            'secret',
            'set',
            'GRAFANA_TOKEN',
            '--team',
            'platform',
            '--host',
            'grafana.example.com',
            '--host',
            '*.grafana.net'
          ],
          api.fetch,
          'glsa_secret\n'
        )
        yield* kitman(['secret', 'list', '--team', 'platform'], api.fetch)
        yield* kitman(['secret', 'delete', 'GRAFANA_TOKEN', '--team', 'platform'], api.fetch)

        expect(api.requests.filter(request => !request.url.endsWith('/teams'))).toEqual([
          {
            method: 'PUT',
            url: `${apiUrl}/v1/workspaces/workspace-1/secrets/GRAFANA_TOKEN`,
            body: { value: 'glsa_secret', teamId: 'team-1', hosts: ['grafana.example.com', '*.grafana.net'] }
          },
          { method: 'GET', url: `${apiUrl}/v1/workspaces/workspace-1/secrets?teamId=team-1` },
          { method: 'DELETE', url: `${apiUrl}/v1/workspaces/workspace-1/secrets/GRAFANA_TOKEN?teamId=team-1` }
        ])

        const output = yield* logged

        expect(output).toContain('Set GRAFANA_TOKEN for Team platform')
        expect(output).toContain('A Step may send it only to grafana.example.com')
        expect(output).toContain(
          'GRAFANA_TOKEN  team team-1  hosts grafana.example.com  set by user-1 at 2026-10-13T00:00:00.000Z'
        )
        expect(output).toContain('Deleted GRAFANA_TOKEN from Team platform')
        expect(output).not.toContain('glsa_secret')
      })
    )
  )

  it.live("sets the Workspace's Secret without --team", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(['secret', 'set', 'GRAFANA_TOKEN'], api.fetch, 'glsa_secret')

        expect(api.requests).toEqual([
          {
            method: 'PUT',
            url: `${apiUrl}/v1/workspaces/workspace-1/secrets/GRAFANA_TOKEN`,
            body: { value: 'glsa_secret' }
          }
        ])
      })
    )
  )

  it.live('never takes the value as an argument, and refuses an empty stdin', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        expect(
          yield* failureMessage(kitman(['secret', 'set', 'GRAFANA_TOKEN', 'glsa_secret'], api.fetch, 'ignored'))
        ).toBe('secret set reads the value from stdin, never from an argument: <command> | kitman secret set <name>')
        expect(yield* failureMessage(kitman(['secret', 'set', 'GRAFANA_TOKEN'], api.fetch))).toBe(
          'secret set read no value from stdin'
        )
        expect(api.requests.filter(request => request.method === 'PUT')).toEqual([])
      })
    )
  )
})
