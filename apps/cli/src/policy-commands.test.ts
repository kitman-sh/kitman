import { describe, expect, it } from '@effect/vitest'
import type { PolicyBlockSummary, PolicyName } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const policies = `${apiUrl}/v1/workspaces/workspace-1/policies`

const block = (
  level: 'workspace' | 'team' | 'run',
  named: { readonly teamId?: string; readonly runId?: string } = {},
  policy: PolicyName = 'webSearch'
): PolicyBlockSummary => ({
  policy,
  level,
  ...named,
  blockedByActorType: 'human',
  blockedByActorId: 'user-1',
  blockedAt: '2026-12-25T00:00:00.000Z'
})

const fakeApi = (blocked: readonly PolicyBlockSummary[] = []) => {
  const requests: { readonly method: string; readonly url: string; readonly body?: unknown }[] = []

  const routes = new Map<string, () => Response>([
    [
      'GET /v1/workspaces/workspace-1/teams',
      () =>
        Response.json({ items: [{ id: 'team-1', key: 'PLATFORM', name: 'Platform', memberCount: 1, isMember: true }] })
    ],
    ['GET /v1/workspaces/workspace-1/policies', () => Response.json({ items: blocked })],
    ...(['webSearch', 'subscriptions'] as const).flatMap((policy): [string, () => Response][] => [
      [`PUT /v1/workspaces/workspace-1/policies/${policy}`, () => Response.json(block('team', {}, policy))],
      [`DELETE /v1/workspaces/workspace-1/policies/${policy}`, () => Response.json({ unblocked: policy })]
    ])
  ])

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const body = jsonBody(init)
    const { pathname } = new URL(url)

    if (!pathname.endsWith('/teams')) requests.push({ method, url, ...(body === undefined ? undefined : { body }) })

    return routes.get(`${method} ${pathname}`)?.() ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1', activeTeamId: 'team-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

describe('kitman policy', () => {
  it.live.each(['webSearch', 'subscriptions'])(
    'blocks, shows and unblocks %s for the Workspace, a Team and a Run',
    policy =>
      cliTest(() =>
        Effect.gen(function* () {
          yield* loggedIn
          const api = fakeApi()

          const levels = [
            { flags: ['--workspace'], scope: { level: 'workspace' }, query: 'level=workspace', name: 'the Workspace' },
            {
              flags: ['--team', 'platform'],
              scope: { teamId: 'team-1' },
              query: 'teamId=team-1',
              name: 'Team platform'
            },
            { flags: ['--run', 'run-1'], scope: { runId: 'run-1' }, query: 'runId=run-1', name: 'Run run-1' }
          ]

          for (const { flags } of levels)
            for (const args of [['block', policy], ['show'], ['unblock', policy]])
              yield* kitman(['policy', ...args, ...flags], api.fetch)

          expect(api.requests).toEqual(
            levels.flatMap(({ scope, query }) => [
              { method: 'PUT', url: `${policies}/${policy}`, body: scope },
              { method: 'GET', url: `${policies}?${query}` },
              { method: 'DELETE', url: `${policies}/${policy}?${query}` }
            ])
          )

          const output = yield* logged

          for (const { name } of levels) {
            expect(output).toContain(`Blocked ${policy} for ${name}, from each Run's next Step on`)
            expect(output).toContain(`Lifted ${name}'s own block of ${policy}`)
          }
        })
      )
  )

  it.live('shows each level that blocks a policy, or that none does', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        yield* kitman(
          ['policy', 'show', '--run', 'run-1'],
          fakeApi([
            block('workspace'),
            { policy: 'webSearch', level: 'team' },
            block('team', { teamId: 'team-1' }),
            block('run', { runId: 'run-0' }),
            block('run', { runId: 'run-1' }),
            block('team', { teamId: 'team-1' }, 'subscriptions')
          ]).fetch
        )

        const blocked = yield* logged

        for (const level of ['the Workspace', 'the Team team-1', 'the Run run-0', 'the Run run-1'])
          expect(blocked).toContain(`webSearch  blocked by ${level}  set by user-1 at 2026-12-25T00:00:00.000Z`)

        expect(blocked.split('\n')).toContain('webSearch  blocked by the Team')
        expect(blocked).toContain('subscriptions  blocked by the Team team-1  set by user-1')

        yield* kitman(['policy', 'show', '--workspace'], fakeApi().fetch)

        expect(yield* logged).toContain(
          'webSearch  allowed for the Workspace; a repository may block it in its kitman.config.ts'
        )
      })
    )
  )

  it.live('asks for one level and a policy Kitman has', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()
        const refused = (...args: string[]) => failureMessage(kitman(['policy', ...args], api.fetch))

        const oneLevel =
          'Name one of --workspace, --team <team> or --run <run>; a repository blocks its own in its kitman.config.ts'

        expect(yield* refused('block', 'webSearch')).toBe(oneLevel)
        expect(yield* refused('show')).toBe(oneLevel)
        expect(yield* refused('unblock', 'webSearch', '--workspace', '--run', 'run-1')).toBe(oneLevel)
        expect(yield* refused('block', 'search', '--workspace')).toBe(
          'Unknown policy search; Kitman has webSearch, subscriptions'
        )
        expect(yield* refused('block', '--workspace')).toBe('policy block needs a policy: webSearch, subscriptions')
        expect(yield* refused('block', 'webSearch', '--workspace', 'acme')).toBe(
          'policy block does not take acme; --workspace takes no value'
        )
        expect(yield* refused('show', 'webSearch', '--workspace')).toBe(
          'policy show does not take webSearch; --workspace takes no value'
        )
        expect(yield* refused('allow', 'webSearch', '--workspace')).toBe('Unknown policy command: allow')
        expect(api.requests).toEqual([])
      })
    )
  )
})
