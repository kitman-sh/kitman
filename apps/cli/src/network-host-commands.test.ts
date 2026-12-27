import { describe, expect, it } from '@effect/vitest'
import { EnvironmentDefaultHosts } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

type Recorded = { readonly method: string; readonly url: string; readonly body?: unknown }

const allowed = {
  host: 'github.com',
  effect: 'allow',
  teamId: 'team-1',
  addedByActorType: 'human',
  addedByActorId: 'user-1',
  addedAt: '2026-11-08T00:00:00.000Z'
}

const blocked = {
  host: 'evil.example',
  effect: 'block',
  addedByActorType: 'human',
  addedByActorId: 'user-1',
  addedAt: '2026-12-24T00:00:00.000Z'
}

const ofRun = {
  host: 'docs.example',
  effect: 'allow',
  runId: 'run-1',
  addedByActorType: 'human',
  addedByActorId: 'user-1',
  addedAt: '2026-12-25T00:00:00.000Z'
}

const fakeApi = () => {
  const requests: Recorded[] = []

  const routes = new Map<string, () => Response>([
    [
      'GET /v1/workspaces/workspace-1/teams',
      () =>
        Response.json({ items: [{ id: 'team-1', key: 'PLATFORM', name: 'Platform', memberCount: 1, isMember: true }] })
    ],
    ['GET /v1/workspaces/workspace-1/network-hosts', () => Response.json({ items: [allowed, blocked, ofRun] })],
    ['PUT /v1/workspaces/workspace-1/network-hosts/docs.example', () => Response.json(ofRun)],
    ['DELETE /v1/workspaces/workspace-1/network-hosts/docs.example', () => Response.json({ removed: 'docs.example' })],
    ['PUT /v1/workspaces/workspace-1/network-hosts/evil.example', () => Response.json(blocked)],
    ['DELETE /v1/workspaces/workspace-1/network-hosts/evil.example', () => Response.json({ removed: 'evil.example' })],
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

  it.live('blocks a host for the Workspace, lists it and unblocks it, and allows one for the Workspace', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()
        const hosts = `${apiUrl}/v1/workspaces/workspace-1/network-hosts`

        yield* kitman(['network-host', 'block', 'evil.example', '--workspace'], api.fetch)
        yield* kitman(['network-host', 'list', '--workspace'], api.fetch)
        yield* kitman(['network-host', 'unblock', 'evil.example', '--workspace'], api.fetch)
        yield* kitman(['network-host', 'add', 'github.com', '--workspace'], api.fetch)

        expect(api.requests).toEqual([
          { method: 'PUT', url: `${hosts}/evil.example`, body: { level: 'workspace', effect: 'block' } },
          { method: 'GET', url: `${hosts}?level=workspace` },
          { method: 'DELETE', url: `${hosts}/evil.example?level=workspace&effect=block` },
          { method: 'PUT', url: `${hosts}/github.com`, body: { level: 'workspace' } }
        ])

        const output = yield* logged

        expect(output).toContain('Blocked evil.example for the Workspace, whatever allows it')
        expect(output).toContain('evil.example  workspace  blocked by user-1 at 2026-12-24T00:00:00.000Z')
        expect(output).toContain('Unblocked evil.example for the Workspace')
        expect(output).toContain("The Workspace's agent Steps and checks may now reach github.com")
      })
    )
  )

  it.live("adds a Run's host, lists it and removes it, and blocks none for a Run", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()
        const hosts = `${apiUrl}/v1/workspaces/workspace-1/network-hosts`

        yield* kitman(['network-host', 'add', 'docs.example', '--run', 'run-1'], api.fetch)
        yield* kitman(['network-host', 'list', '--run', 'run-1'], api.fetch)
        yield* kitman(['network-host', 'remove', 'docs.example', '--run', 'run-1'], api.fetch)

        const requests = [
          { method: 'PUT', url: `${hosts}/docs.example`, body: { runId: 'run-1' } },
          { method: 'GET', url: `${hosts}?runId=run-1` },
          { method: 'DELETE', url: `${hosts}/docs.example?runId=run-1` }
        ]

        expect(api.requests).toEqual(requests)

        const output = yield* logged

        expect(output).toContain(
          "Run run-1's agent Steps and checks may now reach docs.example, and those of its Child Runs, until it settles"
        )
        expect(output).toContain('docs.example  run run-1  added by user-1 at 2026-12-25T00:00:00.000Z')
        expect(output).toContain('Removed docs.example from Run run-1')

        expect(
          yield* failureMessage(kitman(['network-host', 'block', 'docs.example', '--run', 'run-1'], api.fetch))
        ).toBe('A Run cannot block a network host; block it with --workspace or --team <team>')
        expect(
          yield* failureMessage(
            kitman(['network-host', 'add', 'docs.example', '--run', 'run-1', '--team', 'platform'], api.fetch)
          )
        ).toBe('Name one of --workspace, --team or --run')
        expect(api.requests).toEqual(requests)
      })
    )
  )

  it.live('lists by group what every Environment reaches, without a login, and as JSON', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        yield* kitman(['network-host', 'list', '--defaults'], api.fetch)
        const lines = (yield* logged).split('\n')

        for (const { group, hosts } of EnvironmentDefaultHosts) {
          const heading = lines.indexOf(group)

          expect(heading).toBeGreaterThan(0)
          expect(lines.slice(heading + 1, heading + 1 + hosts.length).map(line => line.trim().split('  ')[0])).toEqual(
            hosts.map(({ host }) => host)
          )
        }

        expect(lines).toContain('  registry.npmjs.org  (takes uploads; npm, pnpm and Bun install packages from it)')
        expect(lines.at(-1)).toBe(
          "It also reaches Kitman's API and storage, its repository's git host and, for an agent, its model's hosts."
        )

        yield* kitman(['network-host', 'list', '--defaults', '--json'], api.fetch)
        expect(yield* logged).toContain('"group": "GitHub downloads"')

        for (const args of [
          ['list', '--defaults', '--workspace'],
          ['add', 'github.com', '--defaults']
        ])
          expect(yield* failureMessage(kitman(['network-host', ...args], api.fetch))).toBe(
            '--defaults goes with network-host list alone: the defaults are the same for every Workspace'
          )

        expect(api.requests).toEqual([])
      })
    )
  )

  it.live('blocks for a Workspace or Team only, and takes no value after --workspace', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        expect(yield* failureMessage(kitman(['network-host', 'block', 'evil.example'], api.fetch))).toBe(
          'network-host block needs --workspace or --team <team>; a repository names its hosts in its kitman.config.ts and cannot block one'
        )
        expect(
          yield* failureMessage(kitman(['network-host', 'block', 'evil.example', '--workspace', 'acme'], api.fetch))
        ).toBe('network-host block does not take acme; --workspace takes no value')
        expect(api.requests).toEqual([])
      })
    )
  )

  it.live('asks for a level before changing a host', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        expect(yield* failureMessage(kitman(['network-host', 'add', 'github.com'], api.fetch))).toBe(
          'network-host add needs --workspace, --team <team> or --run <run>; a repository names its hosts in its kitman.config.ts and cannot block one'
        )
        expect(
          yield* failureMessage(
            kitman(['network-host', 'add', 'github.com', '--team', 'platform', '--workspace'], api.fetch)
          )
        ).toBe('Name one of --workspace, --team or --run')
        expect(api.requests).toEqual([])
      })
    )
  )
})
