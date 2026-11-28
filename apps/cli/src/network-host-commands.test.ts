import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

type Recorded = { readonly method: string; readonly url: string; readonly body?: unknown }

const allowed = {
  host: 'github.com',
  teamId: 'team-1',
  addedByActorType: 'human',
  addedByActorId: 'user-1',
  addedAt: '2026-11-08T00:00:00.000Z'
}

const fakeApi = () => {
  const requests: Recorded[] = []

  const routes = new Map<string, () => Response>([
    [
      'GET /v1/workspaces/workspace-1/teams',
      () =>
        Response.json({ items: [{ id: 'team-1', key: 'PLATFORM', name: 'Platform', memberCount: 1, isMember: true }] })
    ],
    ['GET /v1/workspaces/workspace-1/network-hosts', () => Response.json({ items: [allowed] })],
    ['PUT /v1/workspaces/workspace-1/network-hosts/github.com', () => Response.json(allowed)],
    ['DELETE /v1/workspaces/workspace-1/network-hosts/github.com', () => Response.json({ removed: 'github.com' })]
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

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

describe('kitman network-host', () => {
  it.live("adds a Team's host, lists it and removes it", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(['network-host', 'add', 'github.com', '--team', 'platform'], api.fetch)
        yield* kitman(['network-host', 'list', '--team', 'platform'], api.fetch)
        yield* kitman(['network-host', 'remove', 'github.com', '--team', 'platform'], api.fetch)

        expect(api.requests.filter(request => !request.url.endsWith('/teams'))).toEqual([
          {
            method: 'PUT',
            url: `${apiUrl}/v1/workspaces/workspace-1/network-hosts/github.com`,
            body: { teamId: 'team-1' }
          },
          { method: 'GET', url: `${apiUrl}/v1/workspaces/workspace-1/network-hosts?teamId=team-1` },
          { method: 'DELETE', url: `${apiUrl}/v1/workspaces/workspace-1/network-hosts/github.com?teamId=team-1` }
        ])

        const output = yield* logged

        expect(output).toContain("Team platform's agent Steps and checks may now reach github.com")
        expect(output).toContain('github.com  team team-1  added by user-1 at 2026-11-08T00:00:00.000Z')
        expect(output).toContain('Removed github.com from Team platform')
      })
    )
  )

  it.live('asks for a Team or the repository before changing a host', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        expect(yield* failureMessage(kitman(['network-host', 'add', 'github.com'], api.fetch))).toBe(
          'network-host add needs --team <team> or --repo'
        )
        expect(
          yield* failureMessage(
            kitman(['network-host', 'add', 'github.com', '--team', 'platform', '--repo'], api.fetch)
          )
        ).toBe('Name either --team or --repo, not both')
        expect(api.requests).toEqual([])
      })
    )
  )
})
