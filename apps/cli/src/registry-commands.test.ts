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

const connection = {
  name: 'images',
  scope: 'team',
  teamId: 'team-1',
  host: 'registry.gitlab.com',
  pathPrefix: 'acme/app',
  username: 'deployer',
  setByActorType: 'human',
  setByActorId: 'user-1',
  setAt: '2026-12-24T00:00:00.000Z'
}

const fakeApi = () => {
  const requests: Recorded[] = []

  const routes = new Map<string, () => Response>([
    [
      'GET /v1/workspaces/workspace-1/teams',
      () =>
        Response.json({ items: [{ id: 'team-1', key: 'PLATFORM', name: 'Platform', memberCount: 1, isMember: true }] })
    ],
    ['GET /v1/workspaces/workspace-1/registry-connections', () => Response.json({ items: [connection] })],
    ['PUT /v1/workspaces/workspace-1/registry-connections/images', () => Response.json(connection)],
    ['DELETE /v1/workspaces/workspace-1/registry-connections/images', () => Response.json({ removed: 'images' })]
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

describe('kitman registry', () => {
  it.live("adds a Team's connection with the credential from stdin, lists it without one and removes it", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(
          [
            'registry',
            'add',
            'images',
            '--host',
            'registry.gitlab.com',
            '--username',
            'deployer',
            '--path-prefix',
            'acme/app',
            '--repository',
            'acme/app/worker',
            '--team',
            'platform'
          ],
          api.fetch,
          'gldt-credential\n'
        )
        yield* kitman(['registry', 'list', '--team', 'platform'], api.fetch)
        yield* kitman(['registry', 'remove', 'images', '--team', 'platform'], api.fetch)

        expect(api.requests.filter(request => !request.url.endsWith('/teams'))).toEqual([
          {
            method: 'PUT',
            url: `${apiUrl}/v1/workspaces/workspace-1/registry-connections/images`,
            body: {
              host: 'registry.gitlab.com',
              username: 'deployer',
              credential: 'gldt-credential',
              pathPrefix: 'acme/app',
              repository: 'acme/app/worker',
              teamId: 'team-1'
            }
          },
          { method: 'GET', url: `${apiUrl}/v1/workspaces/workspace-1/registry-connections?teamId=team-1` },
          { method: 'DELETE', url: `${apiUrl}/v1/workspaces/workspace-1/registry-connections/images?teamId=team-1` }
        ])

        const output = yield* logged

        expect(output).toContain(
          'Added images for Team platform: it pushes to registry.gitlab.com/acme/app as deployer'
        )
        expect(output).toContain(
          'images  team team-1  registry.gitlab.com/acme/app as deployer  set by user-1 at 2026-12-24T00:00:00.000Z'
        )
        expect(output).toContain('Removed images from Team platform')
        expect(output).not.toContain('gldt-credential')
      })
    )
  )

  it.live('never takes the credential as an argument, and asks for what the registry needs', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()
        const login = ['--host', 'registry.gitlab.com', '--username', 'deployer']
        const whole = [...login, '--path-prefix', 'acme/app']

        for (const [args, stdin, message] of [
          [
            ['images', 'gldt-credential', ...whole],
            'ignored',
            'reads the credential from stdin, never from an argument'
          ],
          [['images', '--username', 'deployer'], 'gldt-credential', 'needs --host <host> and --username <user>'],
          [['images', ...login], 'gldt-credential', 'needs --path-prefix <path>, or --repository <path>'],
          [['images', ...whole], '\n', 'read no credential from stdin']
        ] as const)
          expect(yield* failureMessage(kitman(['registry', 'add', ...args], api.fetch, stdin))).toContain(message)

        expect(api.requests).toEqual([])
      })
    )
  )
})
