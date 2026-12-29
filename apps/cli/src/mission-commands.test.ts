import { describe, expect, it } from '@effect/vitest'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, loggedErrors, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

type Recorded = { readonly method: string; readonly path: string; readonly body?: JsonObject }

const fakeApi = (routes: Record<string, (body: JsonObject | undefined) => Response>) => {
  const requests: Recorded[] = []

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const path = new URL(url).pathname
    const body = jsonBody(init)
    requests.push({ method, path, ...(body === undefined ? undefined : { body }) })

    return routes[`${method} ${path}`]?.(body) ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const project = {
  id: 'project-1',
  name: '0.15.0 - Release flows',
  status: 'active',
  milestones: [{ id: 'milestone-1', name: 'Flows', position: 0 }],
  progress: { completed: 1, total: 2, percent: 50 },
  teams: [],
  visibility: 'workspace',
  memberIds: [],
  revision: 1
}

const detail = {
  ...project,
  promise: 'Releases ship themselves',
  gateTaskId: 'task-9',
  repositories: [
    {
      repoBindingId: 'repo-1',
      repository: 'acme/platform',
      defaultBranch: 'main',
      targetBranch: 'release/0.15',
      branch: 'release/0.15',
      delivering: {
        id: 'cr-9',
        provider: 'gitlab',
        number: '9',
        title: 'Deliver 0.15.0',
        url: 'https://gitlab.com/acme/platform/-/merge_requests/9',
        sourceBranch: 'release/0.15',
        targetBranch: 'main',
        draft: false,
        state: 'behind'
      },
      unreleased: [
        {
          id: 'task-2',
          key: 'KIT-2',
          title: 'Faster totals',
          changeRequests: [{ id: 'cr-2', provider: 'gitlab', number: '42', title: 'Faster totals', url: 'u' }]
        }
      ],
      releases: [
        {
          id: 'release-1',
          workspaceId: 'workspace-1',
          repoBindingId: 'repo-1',
          repository: 'acme/platform',
          tag: '0.15.0-rc.1',
          version: '0.15.0-rc.1',
          prerelease: true,
          branch: 'release/0.15',
          notes: '',
          source: 'run',
          state: 'read',
          publishedAt: '2026-11-27T10:00:00.000Z',
          createdAt: '2026-11-27T10:00:00.000Z'
        }
      ],
      releasesTruncated: false,
      latestRun: {
        runId: 'run-7',
        status: 'completed',
        outcome: 'deploy_failed',
        failed: true,
        kind: 'mission',
        published: { runId: 'run-7', tag: '0.15.0', revision: 'abc' },
        createdAt: '2026-11-27T11:00:00.000Z'
      },
      teamId: 'team-1',
      inputDefaults: [
        {
          when: 'release-due',
          defaults: [{ field: 'deployTarget', value: 'staging', layer: 'mission', when: 'release-due' }]
        }
      ]
    },
    {
      repoBindingId: 'repo-2',
      repository: 'acme/docs',
      defaultBranch: 'main',
      targetBranch: null,
      branch: 'main',
      unreleased: [],
      releases: [],
      releasesTruncated: false,
      inputDefaults: []
    }
  ]
}

const gateTask = {
  id: 'task-9',
  key: 'KIT-9',
  title: 'Prove releases ship themselves',
  state: { id: 'state-1', name: 'In Progress', category: 'started', color: '#888888' }
}

const plan = (extra: JsonObject = {}) => ({
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  teamId: 'team-1',
  kind: 'milestone',
  milestoneId: 'milestone-1',
  milestoneName: 'Flows',
  when: 'release-due',
  whenClauses: ['release-due'],
  branch: 'release/0.15',
  base: 'main',
  version: '0.15.0',
  candidate: true,
  tasks: [{ id: 'task-2', key: 'KIT-2', title: 'Faster totals' }],
  deployTarget: 'staging',
  input: { deployTarget: 'staging' },
  inputSources: [{ field: 'deployTarget', layer: 'mission', when: 'release-due' }],
  ...extra
})

const continues = { runId: 'run-7', tag: '0.15.0', revision: 'abc' }

const routes = (released: (body: JsonObject | undefined) => Response) => ({
  'GET /v1/workspaces/workspace-1/missions': () => Response.json({ items: [project] }),
  'GET /v1/workspaces/workspace-1/missions/project-1': () => Response.json(detail),
  'GET /v1/workspaces/workspace-1/tasks/task-9': () => Response.json(gateTask),
  'GET /v1/workspaces/workspace-1/tasks/KIT-9': () => Response.json(gateTask),
  'GET /v1/workspaces/workspace-1/missions/project-1/updates': () =>
    Response.json({
      items: [
        {
          id: 'update-1',
          projectId: 'project-1',
          authorId: 'ada',
          draftedBy: { kind: 'agent', agent: 'PM', runId: 'run-1' },
          approvedBy: 'ada',
          health: 'at_risk',
          note: 'Two Runs failed; retrying.',
          postedAt: '2026-11-27T10:00:00.000Z'
        },
        {
          id: 'update-auto',
          projectId: 'project-1',
          authorId: 'ada',
          draftedBy: { kind: 'agent', agent: 'PM', runId: 'run-2' },
          autoPosted: { grantId: 'grant-1', grantedBy: 'ada' },
          health: 'on_track',
          note: 'Back on track.',
          postedAt: '2026-11-25T10:00:00.000Z'
        },
        {
          id: 'update-0',
          projectId: 'project-1',
          authorId: 'bob',
          draftedBy: { kind: 'person', userId: 'bob' },
          approvedBy: 'bob',
          health: 'on_track',
          note: 'Started.',
          postedAt: '2026-11-20T10:00:00.000Z'
        }
      ]
    }),
  'GET /v1/workspaces/workspace-1/teams': () =>
    Response.json({ items: [{ id: 'team-1', key: 'PLATFORM', name: 'Platform', memberCount: 1, isMember: true }] }),
  'GET /v1/workspaces/workspace-1/teams/team-1': () =>
    Response.json({
      members: [{ id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' }],
      nonMembers: [{ id: 'bob', name: 'Bob', email: 'bob@example.com' }]
    }),
  'POST /v1/workspaces/workspace-1/missions/project-1/release': released
})

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

describe('kitman mission', () => {
  it.live('takes no project command: it is a Mission now', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi(routes(() => new Response('unused', { status: 500 })))

        expect(yield* failureMessage(kitman(['project', 'show', '0.15.0 - Release flows'], api.fetch))).toContain(
          'Unknown command: project'
        )
        expect(api.requests).toEqual([])
      })
    )
  )

  it.live('show says where its work is in each repository, what waits, what it released and its Releases’ Input', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi(routes(() => new Response('unused', { status: 500 })))

        yield* kitman(['mission', 'show', '0.15.0 - Release flows'], api.fetch)

        const output = yield* logged

        expect(output).toContain(
          '0.15.0 - Release flows\nPromise: Releases ship themselves\nGate Task: KIT-9  Prove releases ship themselves (In Progress)'
        )
        expect(output).toContain('acme/platform')
        expect(output).toContain(
          'Its work merges into release/0.15, delivered into main by !9 Deliver 0.15.0, behind main'
        )
        expect(output).toContain('Merged into release/0.15, not yet released:\n    KIT-2  Faster totals  !42')
        expect(output).toContain('0.15.0-rc.1  prerelease  published 2026-11-27T10:00:00.000Z from release/0.15')
        expect(output).toContain(
          'Latest Release Run: run-7 completed, deploy failed (0.15.0); Release now deploys 0.15.0 again, cutting nothing'
        )
        expect(output).toContain('deployTarget = "staging"  (from its Mission, for release-due)')
        expect(output).toContain(
          'acme/docs\n  Its work merges into main, the default branch, so nothing needs to deliver it.'
        )
        expect(output).toContain('Nothing merged into main waits for a Release')
        expect(output).toContain('No Releases yet')
      })
    )
  )

  it.live('update sets its Promise, gate Task by key and status', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          ...routes(() => new Response('unused', { status: 500 })),
          'PATCH /v1/workspaces/workspace-1/missions/project-1': body => Response.json({ ...detail, ...body })
        })

        yield* kitman(
          [
            'mission',
            'update',
            'project-1',
            '--promise',
            'Releases ship themselves',
            '--gate',
            'KIT-9',
            '--status',
            'completed'
          ],
          api.fetch
        )

        expect(api.requests.filter(request => request.method === 'PATCH')).toEqual([
          {
            method: 'PATCH',
            path: '/v1/workspaces/workspace-1/missions/project-1',
            body: { promise: 'Releases ship themselves', gateTaskId: 'task-9', status: 'completed' }
          }
        ])
        expect(yield* logged).toContain('Status: completed')
        expect(
          yield* failureMessage(kitman(['mission', 'update', 'project-1', '--status', 'done'], api.fetch))
        ).toContain('--status takes one of planned, active, paused, completed, canceled, not done')
        expect(
          yield* failureMessage(kitman(['mission', 'update', 'project-1', '--promise', '--json'], api.fetch))
        ).toContain('--promise requires a value')
        expect(api.requests.filter(request => request.method === 'PATCH')).toHaveLength(1)
      })
    )
  )

  it.live('updates says who drafted and who approved each posted Update', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi(routes(() => new Response('unused', { status: 500 })))

        yield* kitman(['mission', 'updates', 'project-1'], api.fetch)

        expect(yield* logged).toContain(
          '2026-11-27T10:00:00.000Z at_risk\nDrafted by PM, approved by Ada Lovelace\nTwo Runs failed; retrying.\n\n' +
            '2026-11-25T10:00:00.000Z on_track\nPosted by the PM (auto-post allowed by Ada Lovelace)\nBack on track.\n\n' +
            '2026-11-20T10:00:00.000Z on_track\nDrafted by Bob, approved by Bob\nStarted.'
        )
      })
    )
  )

  it.live('updates auto lets the PM post without approval, and approve takes it back', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi({
          ...routes(() => new Response('unused', { status: 500 })),
          'PUT /v1/workspaces/workspace-1/missions/project-1/updates/autopost': body =>
            Response.json(
              body?.['on'] === true
                ? {
                    projectId: 'project-1',
                    on: true,
                    grantId: 'grant-1',
                    grantedBy: 'ada',
                    grantedAt: '2026-12-01T10:00:00.000Z'
                  }
                : { projectId: 'project-1', on: false }
            )
        })

        yield* kitman(['mission', 'updates', 'project-1', 'auto'], api.fetch)
        yield* kitman(['mission', 'updates', 'project-1', 'approve'], api.fetch)

        expect(api.requests.filter(request => request.method === 'PUT')).toEqual([
          { method: 'PUT', path: '/v1/workspaces/workspace-1/missions/project-1/updates/autopost', body: { on: true } },
          { method: 'PUT', path: '/v1/workspaces/workspace-1/missions/project-1/updates/autopost', body: { on: false } }
        ])

        const output = yield* logged

        expect(output).toContain('the PM posts its Updates without approval (allowed by Ada Lovelace)')
        expect(output).toContain("the PM's Updates wait for approval")
        expect(yield* failureMessage(kitman(['mission', 'updates', 'project-1', 'always'], api.fetch))).toContain(
          'takes auto or approve, not always'
        )
      })
    )
  )

  it.live('release shows what it would tag, land and deploy, and starts nothing without --yes', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi(routes(() => Response.json({ preview: true, plan: 'plan-1', repositories: [plan()] })))

        yield* kitman(['mission', 'release', 'project-1', '--milestone', 'Flows', '--when', 'release-due'], api.fetch)

        expect(api.requests.filter(request => request.method === 'POST')).toEqual([
          {
            method: 'POST',
            path: '/v1/workspaces/workspace-1/missions/project-1/release',
            body: { milestoneId: 'milestone-1', when: 'release-due', preview: true }
          }
        ])

        const output = yield* logged

        expect(output).toContain("acme/platform: as Milestone Flows's close, When Clause release-due")
        expect(output).toContain('Tags the next release candidate of 0.15.0 on release/0.15, which delivers into main')
        expect(output).toContain(
          'Merges nothing; ships KIT-2, already merged into release/0.15\n    KIT-2  Faster totals'
        )
        expect(output).toContain('Deploys to staging')
        expect(output).toContain('Input: deployTarget from its Mission, for release-due')
        expect(output).toContain('Nothing started; give --yes to start it')
      })
    )
  )

  it.live('release --yes shows the plan, then starts exactly that plan and names each repository’s outcome', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi(
          routes(body =>
            Response.json(
              body?.preview === true
                ? {
                    preview: true,
                    plan: 'plan-1',
                    repositories: [plan({ kind: 'mission', candidate: false, continues })]
                  }
                : {
                    preview: false,
                    plan: 'plan-1',
                    repositories: [
                      plan({ kind: 'mission', candidate: false, continues, runId: 'run-8' }),
                      plan({
                        repoBindingId: 'repo-2',
                        repository: 'acme/docs',
                        blocked: 'Loop "release" is not published'
                      })
                    ]
                  }
            )
          )
        )

        yield* kitman(['mission', 'release', '0.15.0 - Release flows', '--yes'], api.fetch)

        expect(api.requests.filter(request => request.method === 'POST').map(request => request.body)).toEqual([
          { preview: true },
          { confirm: 'plan-1' }
        ])

        const output = yield* logged

        expect(output).toContain(
          'Tags nothing new: 0.15.0, published at abc by the Release that failed, is deployed again on release/0.15'
        )
        expect(output).toContain('Started acme/platform: Run run-8')
        expect(output).toContain('acme/docs: Loop "release" is not published')
      })
    )
  )

  it.live('release --yes --json prints the plan it showed beside what it started', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi(
          routes(body =>
            Response.json(
              body?.preview === true
                ? { preview: true, plan: 'plan-1', repositories: [plan()] }
                : { preview: false, plan: 'plan-1', repositories: [plan({ runId: 'run-8' })] }
            )
          )
        )

        yield* kitman(['mission', 'release', 'project-1', '--yes', '--json'], api.fetch)

        const printed = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(yield* logged)

        expect(printed).toMatchObject({
          preview: { preview: true, plan: 'plan-1' },
          started: { preview: false, repositories: [{ runId: 'run-8' }] }
        })
      })
    )
  )

  it.live('release refuses a Milestone the Project lacks', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = fakeApi(routes(() => Response.json({ preview: true, repositories: [] })))

        expect(
          yield* failureMessage(kitman(['mission', 'release', 'project-1', '--milestone', 'Nope'], api.fetch))
        ).toBe('0.15.0 - Release flows has no Milestone named Nope')
      })
    )
  )
})

describe('kitman mission delivery-grant', () => {
  const grantPath = '/v1/workspaces/workspace-1/missions/project-1/delivery-grant'

  const grant = {
    active: true,
    grantId: 'grant-1',
    ceiling: 'deploy',
    deployTargets: ['staging', 'production'],
    grantedBy: 'ada',
    grantedAt: '2026-12-01T10:00:00.000Z',
    expiresAt: '2027-01-10T23:59:59.999Z'
  }

  const act = (id: string, extra: JsonObject) => ({
    id,
    grantId: 'grant-1',
    grantedBy: 'ada',
    stepKey: 'deliver',
    actedAt: '2026-12-02T10:00:00.000Z',
    updatedAt: '2026-12-02T10:05:00.000Z',
    ...extra
  })

  const acts = {
    items: [
      act('act-4', { act: 'deploy', outcome: 'deployed', tag: '0.15.0', deployTarget: 'staging' }),
      act('act-3', { act: 'tag', outcome: 'tagged', tag: '0.15.0' }),
      act('act-2', { act: 'merge', outcome: 'merged', changeRequestId: 'cr-2' }),
      act('act-1', { act: 'merge', outcome: 'refused', changeRequestId: 'cr-gone', detail: 'The grant expired' })
    ]
  }

  const grantApi = (overrides: Parameters<typeof fakeApi>[0] = {}) =>
    fakeApi({
      ...routes(() => new Response('unused', { status: 500 })),
      [`GET ${grantPath}`]: () => Response.json(grant),
      [`GET ${grantPath}/acts`]: () => Response.json(acts),
      [`PUT ${grantPath}`]: body =>
        Response.json({
          active: true,
          grantId: 'grant-2',
          deployTargets: [],
          grantedBy: 'ada',
          grantedAt: '2026-12-01T10:00:00.000Z',
          ...body
        }),
      [`DELETE ${grantPath}`]: () => Response.json({ active: false }),
      'GET /v1/change-requests/cr-2': () => Response.json({ id: 'cr-2', provider: 'gitlab', externalId: '42' }),
      ...overrides
    })

  const boundary =
    "Note: the grant bounds Kitman's own merge, tag and deploy steps. It does not bound external CI deploys that a merge or tag push triggers automatically."

  it.live('shows the active grant and its recent acts', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        yield* kitman(['mission', 'delivery-grant', '0.15.0 - Release flows'], grantApi().fetch)

        expect(yield* logged).toBe(
          [
            '0.15.0 - Release flows: delivery grant up to deploy',
            'Deploy Targets: staging, production',
            'Given by: Ada Lovelace, 2026-12-01T10:00:00.000Z',
            'Ends: 2027-01-10T23:59:59.999Z',
            '',
            'Recent acts, newest first:',
            '  2026-12-02T10:00:00.000Z  deploy 0.15.0 to staging  deployed',
            '  2026-12-02T10:00:00.000Z  tag 0.15.0  tagged',
            '  2026-12-02T10:00:00.000Z  merge !42  merged',
            '  2026-12-02T10:00:00.000Z  merge cr-gone  refused: The grant expired'
          ].join('\n')
        )
      })
    )
  )

  it.live('shows a grant without targets or an end date, and says when older acts are left out', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const { expiresAt: _, ...endless } = grant

        const api = grantApi({
          [`GET ${grantPath}`]: () => Response.json({ ...endless, ceiling: 'merge', deployTargets: [] }),
          [`GET ${grantPath}/acts`]: () => Response.json({ ...acts, nextCursor: 'older' })
        })

        yield* kitman(['mission', 'delivery-grant', 'project-1'], api.fetch)

        const output = yield* logged

        expect(output).toContain('delivery grant up to merge\nGiven by: Ada Lovelace')
        expect(output).not.toContain('Deploy Targets:')
        expect(output).not.toContain('Ends:')
        expect(output).toContain('\n  and older acts')
      })
    )
  )

  it.live('shows that the grant is off, with the acts recorded under past grants', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const off = { [`GET ${grantPath}`]: () => Response.json({ active: false }) }
        const none = { ...off, [`GET ${grantPath}/acts`]: () => Response.json({ items: [] }) }

        yield* kitman(['mission', 'delivery-grant', 'project-1'], grantApi(off).fetch)

        const withActs = yield* logged

        expect(withActs).toContain('0.15.0 - Release flows: delivery grant off\n\nRecent acts, newest first:')
        expect(withActs).toContain('tag 0.15.0  tagged')

        yield* kitman(['mission', 'delivery-grant', 'project-1'], grantApi(none).fetch)

        expect((yield* logged).slice(withActs.length)).toBe(
          '\n0.15.0 - Release flows: delivery grant off\n\nNo acts recorded'
        )
      })
    )
  )

  it.live('--json prints the grant and its acts as they are', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        yield* kitman(['mission', 'delivery-grant', 'project-1', '--json'], grantApi().fetch)

        expect(yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(yield* logged)).toEqual({
          grant,
          acts
        })
      })
    )
  )

  for (const { args, body, shown } of [
    { args: ['merge'], body: { ceiling: 'merge' }, shown: ['delivery grant up to merge'] },
    {
      args: ['tag', '--expires', '2027-01-10'],
      body: { ceiling: 'tag', expiresAt: '2027-01-10T23:59:59.999Z' },
      shown: ['delivery grant up to tag', 'Ends: 2027-01-10T23:59:59.999Z']
    },
    {
      args: ['deploy', '--target', 'staging', '--target', 'production', '--expires', '2027-01-10T12:00:00+02:00'],
      body: { ceiling: 'deploy', deployTargets: ['staging', 'production'], expiresAt: '2027-01-10T10:00:00.000Z' },
      shown: ['delivery grant up to deploy', 'Deploy Targets: staging, production', 'Ends: 2027-01-10T10:00:00.000Z']
    }
  ])
    it.live(`set --ceiling ${args.join(' ')} saves the grant and says what it does not bound`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          yield* loggedIn

          const api = grantApi()

          yield* kitman(['mission', 'delivery-grant', 'project-1', 'set', '--ceiling', ...args], api.fetch)

          expect(api.requests.filter(request => request.method !== 'GET')).toEqual([
            { method: 'PUT', path: grantPath, body }
          ])

          const output = yield* logged

          for (const line of [...shown, 'Given by: Ada Lovelace', boundary]) expect(output).toContain(line)
        })
      )
    )

  it.live('set --json prints only the saved grant to stdout, and the note to stderr', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        yield* kitman(
          ['mission', 'delivery-grant', 'project-1', 'set', '--ceiling', 'merge', '--json'],
          grantApi().fetch
        )

        expect(yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(yield* logged)).toMatchObject({
          active: true,
          grantId: 'grant-2',
          ceiling: 'merge'
        })
        expect(yield* loggedErrors).toContain(boundary)
      })
    )
  )

  it.live('refuses arguments that name no valid grant before it asks Kitman anything', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = grantApi()

        for (const [args, message] of [
          [['set'], 'set takes --ceiling merge, tag or deploy'],
          [['set', '--ceiling', 'release'], '--ceiling takes merge, tag or deploy, not release'],
          [['set', '--ceiling', '--json'], '--ceiling requires a value'],
          [['set', '--ceiling', 'deploy'], '--ceiling deploy takes at least one --target'],
          [['set', '--ceiling', 'merge', '--target', 'staging'], '--target goes only with --ceiling deploy'],
          [['set', '--ceiling', 'tag', '--target', 'staging'], '--target goes only with --ceiling deploy'],
          [['set', '--ceiling', 'deploy', '--target', 'staging', 'production'], 'takes no production'],
          [['set', '--ceiling', 'merge', '--expires', 'tomorrow'], '--expires takes a date'],
          [['set', '--ceiling', 'merge', '--expires', '2027-02-30'], '--expires takes a date'],
          [['give'], 'takes set or end, not give'],
          [['--ceiling', 'merge'], '--ceiling, --target and --expires go only with set'],
          [['end', '--target', 'staging'], '--ceiling, --target and --expires go only with set']
        ] as const)
          expect(
            yield* failureMessage(kitman(['mission', 'delivery-grant', 'project-1', ...args], api.fetch))
          ).toContain(message)

        expect(api.requests).toEqual([])
      })
    )
  )

  it.live('end ends the grant', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const api = grantApi()

        yield* kitman(['mission', 'delivery-grant', 'project-1', 'end'], api.fetch)

        expect(api.requests.filter(request => request.method !== 'GET')).toEqual([
          { method: 'DELETE', path: grantPath }
        ])
        expect(yield* logged).toBe('0.15.0 - Release flows: its delivery grant has ended')
      })
    )
  )

  it.live('end --json prints the grant as it is now', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        yield* kitman(['mission', 'delivery-grant', 'project-1', 'end', '--json'], grantApi().fetch)

        expect(yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(yield* logged)).toEqual({
          active: false
        })
      })
    )
  )
})
