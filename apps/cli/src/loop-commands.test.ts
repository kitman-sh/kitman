import { describe, expect, it } from '@effect/vitest'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { CliError } from './errors'
import { Git } from './repo-binding-setup'
import { cliTest, fakeFetch, jsonBody, logged, loggedLines, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

type Recorded = { readonly method: string; readonly url: string; readonly body?: unknown }

const fakeApi = (routes: Record<string, () => Response>) => {
  const requests: Recorded[] = []

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const body = jsonBody(init)
    requests.push({ method, url, ...(body === undefined ? undefined : { body }) })

    return routes[`${method} ${new URL(url).pathname}`]?.() ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const json = (value: JsonValue) => () => Response.json(value)

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1', activeTeamId: 'team-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(
    withFetch(fetch),
    Effect.provideService(Git, () => Effect.fail(new CliError({ message: 'not a git repository' })))
  )

const teamsRoute = {
  'GET /v1/workspaces/workspace-1/teams': json({
    items: [
      { id: 'team-1', key: 'PLATFORM', name: 'Platform', memberCount: 1, isMember: true },
      { id: 'team-kit', key: 'KIT', name: 'Kitman', memberCount: 1, isMember: true }
    ]
  })
}

const resolved = {
  id: 'build',
  title: 'Build',
  layer: 'team',
  kit: '@acme/loops',
  digest: 'b'.repeat(64),
  offers: [],
  publishedAt: '2026-10-09T00:00:00.000Z'
}

describe('kitman loop', () => {
  it.live('lists each Loop with its layer, Kit and digest', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({ 'GET /v1/workspaces/workspace-1/program-loops': json({ items: [resolved] }) })

        yield* kitman(['loop', 'list'], api.fetch)

        expect(api.requests[0]?.url).toBe(`${apiUrl}/v1/workspaces/workspace-1/program-loops?teamId=team-1`)
        expect(yield* logged).toContain(`build  team  kit @acme/loops  ${'b'.repeat(64)}`)
      })
    )
  )

  it.live('names the semver a Loop declares beside its id', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/program-loops': json({ items: [{ ...resolved, version: '2.0.0' }] })
        })

        yield* kitman(['loop', 'list'], api.fetch)

        expect(yield* logged).toContain(`build 2.0.0  team  kit @acme/loops  ${'b'.repeat(64)}`)
      })
    )
  )

  it.live('shows the Loop an id resolves to, or that it resolves to nothing', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/program-loops/build': json({
            id: 'build',
            resolved: {
              ...resolved,
              input: [
                { name: 'taskId', description: 'The Task to build.', type: 'string', required: true },
                { name: 'maxRounds', type: 'integer', required: false, default: 3 }
              ],
              when: [
                {
                  name: 'labelled-agent',
                  event: 'tracker.issue.labelled',
                  filter: { label: 'agent' },
                  input: { taskId: 'issue.key' }
                }
              ]
            }
          }),
          'GET /v1/workspaces/workspace-1/program-loops/gone': json({ id: 'gone' })
        })

        yield* kitman(['loop', 'show', 'build'], api.fetch)
        yield* kitman(['loop', 'show', 'gone'], api.fetch)
        const lines = yield* logged

        expect(lines).toContain(`build  team  kit @acme/loops  ${'b'.repeat(64)}`)
        expect(lines).toContain('  input taskId (string, required): The Task to build.')
        expect(lines).toContain('  input maxRounds (integer, optional, default 3)')
        expect(lines).toContain('  when labelled-agent: tracker.issue.labelled (label agent)')
        expect(lines).toContain('gone resolves to nothing here')
      })
    )
  )

  it.live("turns a Loop's When Clause on or off for the active Team, and shows each clause's state", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const shown = (on: boolean) =>
          json({
            id: 'conductor',
            resolved: {
              ...resolved,
              id: 'conductor',
              input: [],
              when: [
                {
                  event: 'change_request.pipeline',
                  filter: { status: 'failed', linked: true },
                  input: { changeRequestId: 'changeRequestId' },
                  optIn: true,
                  on
                }
              ]
            }
          })

        const api = fakeApi({ 'PUT /v1/teams/team-1/program-loops/conductor/when': shown(true) })

        yield* kitman(['loop', 'when', 'conductor', 'change_request.pipeline', 'on'], api.fetch)

        expect(api.requests[0]).toMatchObject({
          method: 'PUT',
          url: `${apiUrl}/v1/teams/team-1/program-loops/conductor/when`,
          body: { event: 'change_request.pipeline', on: true }
        })
        expect(yield* logged).toContain(
          '  when change-request-pipeline: change_request.pipeline (status failed, linked true), opt-in: on'
        )

        const refused = yield* Effect.flip(kitman(['loop', 'when', 'conductor', 'change_request.pipeline'], api.fetch))
        expect(refused.message).toContain('on or off')
      })
    )
  )

  it.live('says a When Clause an Input Default turns off starts no Runs, whatever its switch says', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/program-loops/conductor': json({
            id: 'conductor',
            resolved: {
              ...resolved,
              id: 'conductor',
              input: [],
              when: [{ event: 'release.due', input: {}, on: true, offBy: 'workspace' }]
            }
          })
        })

        yield* kitman(['loop', 'show', 'conductor'], api.fetch)

        expect(yield* logged).toContain(
          '  when release-due: release.due: on, but off for the Workspace under Input Defaults (kitman loop input)'
        )
      })
    )
  )

  it.live('shows what Events started, and why one started nothing', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/teams/team-1/automatic-starts': json({
            items: [
              {
                eventId: 'event-2',
                eventType: 'linear.issue.labeled',
                teamId: 'team-1',
                loop: 'build',
                rejection: 'Loop Input is invalid: /taskId: Expected string',
                at: '2026-10-09T10:00:00.000Z'
              },
              {
                eventId: 'event-1',
                eventType: 'linear.issue.labeled',
                teamId: 'team-1',
                loop: 'build',
                runId: 'run-1',
                at: '2026-10-09T09:00:00.000Z'
              }
            ]
          })
        })

        yield* kitman(['loop', 'starts'], api.fetch)
        const lines = yield* logged

        expect(lines).toContain('linear.issue.labeled -> build: not started: Loop Input is invalid: /taskId')
        expect(lines).toContain('linear.issue.labeled -> build: Run run-1')
      })
    )
  )

  it.live('lists Agents with their layer and Kit', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const agent = {
          id: 'strict-reviewer',
          layer: 'workspace',
          kit: '@acme/agents',
          extends: 'reviewer',
          harness: 'pi',
          model: 'large'
        }

        const api = fakeApi({
          ...teamsRoute,
          'GET /v1/workspaces/workspace-1/program-agents': json({ items: [agent] })
        })

        yield* kitman(['agent', 'list'], api.fetch)

        expect(yield* logged).toContain('strict-reviewer  workspace  kit @acme/agents  extends reviewer  pi  large')
      })
    )
  )

  it.live('lists an Agent’s fallbacks in order, with the layer they came from', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const agent = {
          id: 'implementer',
          layer: 'workspace',
          kit: '@acme/agents',
          harness: 'claude',
          fallbacks: [{ harness: 'codex', model: 'gpt-5', effort: 'low' }, { harness: 'pi' }],
          fieldLayers: { harness: 'workspace', fallbacks: 'workspace' }
        }

        const api = fakeApi({
          ...teamsRoute,
          'GET /v1/workspaces/workspace-1/program-agents': json({ items: [agent] })
        })

        yield* kitman(['agent', 'list'], api.fetch)

        expect(yield* logged).toContain(
          'implementer  workspace  kit @acme/agents  claude (workspace)  fallbacks codex · gpt-5 · low, pi (workspace)'
        )
      })
    )
  )

  it.live('lists the layer each resolved field of an Agent came from', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const agent = {
          id: 'implementer',
          layer: 'team',
          kit: '@acme/agents',
          extends: 'implementer',
          harness: 'pi',
          effort: 'high',
          fieldLayers: { harness: 'workspace', effort: 'team', instructions: 'workspace' }
        }

        const api = fakeApi({
          ...teamsRoute,
          'GET /v1/workspaces/workspace-1/program-agents': json({ items: [agent] })
        })

        yield* kitman(['agent', 'list'], api.fetch)

        expect(yield* logged).toContain(
          'implementer  team  kit @acme/agents  extends implementer  pi (workspace)  high (team)'
        )
      })
    )
  )

  it.live("lists Agents as a --team Team's Runs resolve them, so its harness override shows its layer", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const agent = {
          id: 'code-reviewer',
          layer: 'team',
          kit: 'reviewers-on-claude',
          extends: 'code-reviewer',
          harness: 'claude',
          effort: 'high',
          fieldLayers: { harness: 'team', effort: 'workspace' }
        }

        const api = fakeApi({
          ...teamsRoute,
          'GET /v1/workspaces/workspace-1/program-agents': json({ items: [agent] })
        })

        yield* kitman(['agent', 'list', '--team', 'kit'], api.fetch)
        const lines = yield* loggedLines

        expect(api.requests[0]?.url).toBe(`${apiUrl}/v1/workspaces/workspace-1/program-agents?teamId=kit`)
        expect(lines[0]).toBe("Agents as Team KIT's Runs resolve them, each field with the layer it came from:")
        expect(lines).toContain(
          'code-reviewer  team  kit reviewers-on-claude  extends code-reviewer  claude (team)  high (workspace)'
        )
      })
    )
  )

  it.live('says the list shows the active Team, or only the workspace layer when there is none', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({ ...teamsRoute, 'GET /v1/workspaces/workspace-1/program-agents': json({ items: [] }) })

        yield* kitman(['agent', 'list'], api.fetch)
        expect(api.requests[0]?.url).toBe(`${apiUrl}/v1/workspaces/workspace-1/program-agents?teamId=team-1`)
        expect((yield* loggedLines)[0]).toBe(
          "Agents as the active Team PLATFORM's Runs resolve them, each field with the layer it came from:"
        )

        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
        yield* kitman(['agent', 'list'], api.fetch)
        expect(api.requests.at(-1)?.url).toBe(`${apiUrl}/v1/workspaces/workspace-1/program-agents`)
        expect(yield* logged).toContain(
          "Agents as the Workspace resolves them, the workspace layer only; --team <team> adds a Team's layer:"
        )
      })
    )
  )

  it.live('refuses an option agent list does not take, and an argument, before calling the API', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({ ...teamsRoute, 'GET /v1/workspaces/workspace-1/program-agents': json({ items: [] }) })

        const refused = (args: readonly string[]) => Effect.map(Effect.flip(kitman(args, api.fetch)), e => e.message)

        expect(yield* refused(['agent', 'list', '--limit', '5'])).toBe(
          'kitman agent list does not take --limit; it takes --team <team>, --loop <loop> and --json'
        )
        expect(yield* refused(['agent', 'list', 'reviewer'])).toBe(
          'kitman agent list takes no arguments; it takes --team <team>, --loop <loop> and --json'
        )
        expect(api.requests.some(request => request.url.includes('program-agents'))).toBe(false)
      })
    )
  )

  it.live('refuses a Team the API finds no Team for', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi(teamsRoute)

        const refused = yield* Effect.flip(kitman(['agent', 'list', '--team', 'nope'], api.fetch))

        expect(api.requests[0]?.url).toBe(`${apiUrl}/v1/workspaces/workspace-1/program-agents?teamId=nope`)
        expect(refused.message).toBe('No Team nope in the Workspace')
      })
    )
  )

  it.live('renders applied rules, profiles, and loop/role-scoped rules as "also in <loop>/<role>"', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const agent = {
          id: 'implementer',
          layer: 'workspace',
          kit: '@acme/agents',
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          rules: [{ ruleId: 'rule-1', revision: 2, owner: { workspaceId: 'workspace-1' }, fields: ['candidates'] }],
          profiles: [{ name: 'opus', profileId: 'prof-1', revision: 3, owner: { workspaceId: 'workspace-1' } }],
          scopedRules: [
            {
              ruleId: 'rule-2',
              revision: 1,
              owner: { workspaceId: 'workspace-1' },
              loop: 'build',
              role: 'coder',
              fields: ['effort']
            },
            {
              ruleId: 'rule-3',
              revision: 4,
              owner: { workspaceId: 'workspace-1' },
              loop: 'release',
              fields: ['candidates']
            }
          ]
        }

        const api = fakeApi({
          ...teamsRoute,
          'GET /v1/workspaces/workspace-1/program-agents': json({ items: [agent] })
        })

        yield* kitman(['agent', 'list'], api.fetch)
        const lines = yield* loggedLines

        expect(lines.some(line => line.includes('rules rule-1@r2') && line.includes('profiles opus@r3'))).toBe(true)
        expect(lines).toContain('  also in build/coder (rule rule-2 rev 1, set effort)')
        expect(lines).toContain('  also in release/* (rule rule-3 rev 4, set candidates)')
      })
    )
  )

  it.live('passes --loop to the API and renders each role of the Loop', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const agent = {
          id: 'code-reviewer',
          role: 'reviewer',
          loop: 'build',
          layer: 'workspace',
          kit: '@acme/agents',
          harness: 'codex',
          model: 'gpt-6.3-astra',
          effort: 'high',
          rules: [{ ruleId: 'rule-9', revision: 1, owner: { workspaceId: 'workspace-1' }, fields: ['candidates'] }]
        }

        const api = fakeApi({
          ...teamsRoute,
          'GET /v1/workspaces/workspace-1/program-agents': json({ items: [agent] })
        })

        yield* kitman(['agent', 'list', '--team', 'kit', '--loop', 'build'], api.fetch)
        const lines = yield* loggedLines

        expect(api.requests[0]?.url).toBe(`${apiUrl}/v1/workspaces/workspace-1/program-agents?teamId=kit&loop=build`)
        expect(lines[0]).toBe("Agents in Loop build as Team KIT's Runs resolve them, with matching Agent Rules:")
        expect(lines.some(line => line.startsWith('reviewer  code-reviewer  workspace'))).toBe(true)
      })
    )
  )

  it.live('reports a missing Loop clearly on 404', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          ...teamsRoute,
          'GET /v1/workspaces/workspace-1/program-agents': () =>
            new Response(JSON.stringify({ message: 'Loop "missing" not found' }), {
              status: 404,
              headers: { 'content-type': 'application/json' }
            })
        })

        const refused = yield* Effect.flip(kitman(['agent', 'list', '--loop', 'missing'], api.fetch))

        expect(refused.message).toBe('No Loop missing in the Workspace')
      })
    )
  )
})

describe('kitman loop input', () => {
  const settings = {
    loop: 'release',
    layer: 'team',
    teamId: 'team-kit',
    resolved: true,
    inputSchema: { type: 'object', properties: { prerelease: { type: 'string' } } },
    fields: [{ name: 'prerelease', type: 'string', required: false }],
    when: [{ name: 'milestone-done', event: 'milestone.done' }],
    defaults: [
      {
        values: { rounds: 5 },
        off: false,
        problems: [],
        inherited: [
          { field: 'rounds', value: 3, layer: 'workspace' },
          { field: 'prerelease', value: 'rc', layer: 'workspace' }
        ]
      },
      {
        when: 'milestone-done',
        values: { prerelease: 'beta' },
        off: true,
        starts: { on: false, why: 'it is off here' },
        problems: [{ field: 'prerelease', problem: 'must match pattern' }],
        inherited: []
      }
    ]
  }

  const route = 'PUT /v1/workspaces/workspace-1/program-loops/release/input-defaults'

  it.live("reads a Team's Input Defaults with what each field inherits and from where", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          ...teamsRoute,
          'GET /v1/workspaces/workspace-1/program-loops/release/input-defaults': json(settings)
        })

        yield* kitman(['loop', 'input', 'release', '--team', 'KIT'], api.fetch)
        const lines = yield* loggedLines

        expect(api.requests[1]?.url).toBe(
          `${apiUrl}/v1/workspaces/workspace-1/program-loops/release/input-defaults?teamId=team-kit`
        )
        expect(lines).toEqual([
          'Input Defaults of release for Team KIT:',
          '  every Run',
          '    rounds = 5  (set here)',
          '    prerelease = "rc"  (from the Workspace)',
          '  When Clause milestone-done: starts no Runs here, it is off here',
          '    prerelease = "beta"  (set here)  invalid: must match pattern'
        ])
      })
    )
  )

  it.live("sets a Project's fields for one When Clause, reading each value as JSON or text", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'GET /v1/workspaces/workspace-1/missions': json({
            items: [{ id: 'project-1', name: '0.14.0 - Release flows' }]
          }),
          [route]: json({ ...settings, layer: 'mission', missionId: 'project-1' })
        })

        yield* kitman(
          [
            'loop',
            'input',
            'release',
            '--mission',
            '0.14.0 - Release flows',
            '--when',
            'milestone-done',
            'prerelease=rc',
            'rounds=5',
            'autoFix=true',
            'channel=',
            '--off'
          ],
          api.fetch
        )

        expect(api.requests.at(-1)?.body).toEqual({
          missionId: 'project-1',
          when: 'milestone-done',
          values: { prerelease: 'rc', rounds: 5, autoFix: true },
          unset: ['channel'],
          off: true
        })
      })
    )
  )

  it.live("clears the Workspace's Input Default for the Loop", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          'DELETE /v1/workspaces/workspace-1/program-loops/release/input-defaults': json({
            ...settings,
            layer: 'workspace',
            defaults: [{ values: {}, off: false, problems: [], inherited: [] }]
          })
        })

        yield* kitman(['loop', 'input', 'release', '--clear'], api.fetch)

        expect(api.requests[0]?.method).toBe('DELETE')
        expect(yield* loggedLines).toEqual([
          'Input Defaults of release for the Workspace:',
          '  every Run',
          '    nothing set or inherited'
        ])
      })
    )
  )

  it.live('refuses --off without a When Clause, and --team with --mission', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({})

        const offAlone = yield* Effect.flip(kitman(['loop', 'input', 'release', '--off'], api.fetch))

        const both = yield* Effect.flip(
          kitman(['loop', 'input', 'release', '--team', 'KIT', '--mission', 'x'], api.fetch)
        )

        expect(offAlone.message).toContain('--when')
        expect(both.message).toContain('not both')
        expect(api.requests).toEqual([])
      })
    )
  )
})
