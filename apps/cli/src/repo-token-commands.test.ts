import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Stdio from 'effect/Stdio'
import * as Stream from 'effect/Stream'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const tokens = `/v1/workspaces/workspace-1/repo-bindings/repo-1/tokens`

type Recorded = { readonly method: string; readonly url: string; readonly body?: unknown }

const entered = {
  purpose: 'push',
  enteredByUserId: 'user-1',
  enteredAt: '2026-12-25T00:00:00.000Z',
  endsAt: '2027-06-01T00:00:00.000Z'
}

const fakeApi = () => {
  const requests: Recorded[] = []

  const routes = new Map<string, () => Response>([
    [
      'GET /v1/workspaces/workspace-1/repo-bindings',
      () => Response.json({ items: [{ id: 'repo-1', owner: 'acme', name: 'platform' }] })
    ],
    [`GET ${tokens}`, () => Response.json({ items: [entered] })],
    [`PUT ${tokens}/push`, () => Response.json(entered)],
    [`DELETE ${tokens}/push`, () => Response.json({ removed: 'push' })]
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

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch, stdin = '') =>
  runEffect([...args, '--api-url', apiUrl]).pipe(
    withFetch(fetch),
    Effect.provide(Stdio.layerTest({ stdin: Stream.encodeText(Stream.make(stdin)) }))
  )

describe('kitman repo token', () => {
  it.live('enters a token from stdin, lists it without the token and removes it', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(['repo', 'token', 'set', 'acme/platform', '--purpose', 'push'], api.fetch, 'glpat-entered\n')
        yield* kitman(['repo', 'token', 'list', 'acme/platform'], api.fetch)
        yield* kitman(['repo', 'token', 'remove', 'platform', '--purpose', 'push'], api.fetch)

        expect(api.requests.filter(request => !request.url.endsWith('/repo-bindings'))).toEqual([
          { method: 'PUT', url: `${apiUrl}${tokens}/push`, body: { token: 'glpat-entered' } },
          { method: 'GET', url: `${apiUrl}${tokens}` },
          { method: 'DELETE', url: `${apiUrl}${tokens}/push` }
        ])

        const output = yield* logged

        expect(output).toContain('Entered the push token of acme/platform; it ends 2027-06-01T00:00:00.000Z')
        expect(output).toContain('push  entered by user-1 at 2026-12-25T00:00:00.000Z  ends 2027-06-01T00:00:00.000Z')
        expect(output).toContain('Removed the push token of acme/platform')
        expect(output).not.toContain('glpat-entered')
      })
    )
  )

  it.live('never takes the token as an argument, and asks for a repository, a purpose and a token', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()
        const push = ['--purpose', 'push']

        for (const [args, stdin, message] of [
          [
            ['set', 'platform', 'glpat-entered', ...push],
            'ignored',
            'reads the token from stdin, never from an argument'
          ],
          [['set', ...push], 'glpat-entered', 'needs a repository'],
          [['set', 'platform'], 'glpat-entered', 'needs --purpose fetch, push or agent'],
          [['remove', 'platform'], '', 'needs --purpose fetch, push or agent'],
          [['set', 'platform', ...push], '\n', 'read no token from stdin'],
          [['rotate', 'platform'], '', 'takes set, list or remove']
        ] as const)
          expect(yield* failureMessage(kitman(['repo', 'token', ...args], api.fetch, stdin))).toContain(message)

        expect(api.requests).toEqual([])
      })
    )
  )
})
