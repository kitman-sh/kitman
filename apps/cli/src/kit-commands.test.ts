import { describe, expect, it } from '@effect/vitest'
import { digestSha256 } from '@kitman/core/crypto'
import { decodeJsonStringSync } from '@kitman/core/json'
import type { KitPlanResult } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { cliErrorJson, cliErrorLine } from './cli-error'
import { KitBuilder, runEffect } from './commands'
import { writeUserConfig } from './config'
import { CliError } from './errors'
import { Git } from './repo-binding-setup'
import {
  cliTest,
  failureMessage,
  fakeFetch,
  jsonBody,
  logged,
  loggedErrors,
  makeDir,
  readText,
  withFetch,
  writeText
} from './test-support'

const apiUrl = 'https://api.kitman.test'

const digest = 'a'.repeat(64)

const setupArchive = new TextEncoder().encode('{"files":{},"setup":{}}')

const setupDigest = digestSha256(setupArchive, 'hex')

const baseArchive = new TextEncoder().encode('{"files":{"skills/a/SKILL.md":{"utf8":"A"}},"setup":{}}')

const baseDigest = digestSha256(baseArchive, 'hex')

type Recorded = { readonly method: string; readonly path: string; readonly body?: unknown }

const plan: KitPlanResult = {
  name: '@acme/loops',
  layer: 'team',
  currentVersion: 1,
  currentCommit: 'old-commit',
  loops: { created: ['release'], changed: ['triage'], removed: [] },
  agents: { created: [], changed: [], removed: ['reviewer'] },
  schedules: { created: ['weekly'], changed: [], removed: [], adopted: [{ key: 'nightly', id: 'schedule-1' }] },
  drift: [
    {
      kind: 'schedule',
      key: 'nightly',
      field: 'name',
      declared: 'Nightly',
      live: 'Renamed',
      changedBy: { actorType: 'human', actorId: 'user-2' },
      changedAt: '2026-10-12T00:00:00.000Z'
    }
  ],
  conflicts: [],
  warnings: [{ kind: 'still_named', resource: 'loop', id: 'old', record: 'Schedule "Old"' }],
  secretsWithoutValue: ['GRAFANA_TOKEN']
}

const version = (number: number, commit: string) => ({
  number,
  digest,
  protocolVersion: 1,
  provenance: { commit, clean: true },
  deployedByActorType: 'human',
  deployedByActorId: 'user-1',
  deployedAt: '2026-10-13T00:00:00.000Z',
  status: 'current'
})

const binding = {
  id: 'binding-1',
  repoBindingId: 'repo-1',
  repository: 'acme/platform',
  branch: 'main',
  kitName: '@acme/loops',
  layer: 'workspace',
  createdByUserId: 'user-1',
  createdAt: '2026-10-13T00:00:00.000Z'
}

const fakeApi = (planned = plan) => {
  const requests: Recorded[] = []
  const authorizations: string[] = []

  const routes = new Map<string, () => Response>([
    [
      'GET /v1/workspaces/workspace-1/teams',
      () =>
        Response.json({
          items: [
            { id: 'team-0', key: 'OPS', name: 'Operations', memberCount: 1, isMember: true },
            { id: 'team-1', key: 'PLATFORM', name: 'Platform', memberCount: 1, isMember: true }
          ]
        })
    ],
    [`PUT /v1/workspaces/workspace-1/kit-bundles/${digest}`, () => Response.json({ digest })],
    [`PUT /v1/workspaces/workspace-1/kit-bundles/${setupDigest}`, () => Response.json({ digest: setupDigest })],
    ['POST /v1/workspaces/workspace-1/kits/plan', () => Response.json(planned)],
    ['POST /v1/workspaces/workspace-1/kits/deploy', () => Response.json(version(2, 'new-commit'))],
    ['DELETE /v1/workspaces/workspace-1/kits/%40acme%2Floops', () => Response.json({ removed: '@acme/loops' })],
    ['GET /token', () => Response.json({ value: 'github-id-token' })],
    [
      'GET /v1/workspaces/workspace-1/repo-bindings',
      () =>
        Response.json({
          items: [
            { id: 'repo-1', provider: 'gitlab', host: 'gitlab.com', owner: 'acme', name: 'platform', status: 'active' }
          ]
        })
    ],
    ['GET /v1/workspaces/workspace-1/deploy-bindings', () => Response.json({ items: [binding] })],
    ['POST /v1/workspaces/workspace-1/deploy-bindings', () => Response.json(binding)],
    ['DELETE /v1/workspaces/workspace-1/deploy-bindings/binding-1', () => Response.json({ removed: 'binding-1' })],
    [
      'GET /v1/workspaces/workspace-1/kits/%40acme%2Floops',
      () =>
        Response.json({
          name: '@acme/loops',
          layer: 'team',
          teamId: 'team-1',
          current: version(1, 'old-commit'),
          loops: ['triage'],
          agents: ['reviewer'],
          versions: [version(1, 'old-commit')],
          schedules: [{ key: 'nightly', id: 'schedule-1', name: 'Nightly' }],
          drift: []
        })
    ]
  ])

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const body = jsonBody(init)
    const path = new URL(url).pathname
    requests.push({ method, path, ...(body === undefined ? undefined : { body }) })
    authorizations.push(`${path} ${new Headers(init?.headers).get('authorization')} ${new URL(url).search}`)

    return routes.get(`${method} ${path}`)?.() ?? new Response('not found', { status: 404 })
  })

  return { fetch, requests, authorizations }
}

const build = (clean: boolean) => () =>
  Effect.succeed({
    name: '@acme/loops',
    version: '1.0.0',
    bundle: new TextEncoder().encode('bundle'),
    digest,
    declarations: {
      loops: [],
      agents: {},
      carried: [{ name: '@acme/loops', version: '1.0.0', setup: setupDigest, loops: [], agents: [] }]
    },
    setupArchives: [{ digest: setupDigest, archive: setupArchive }],
    overrides: [],
    protocolVersion: 1,
    provenance: { commit: 'new-commit', clean }
  })

/** A clone that has `old-commit`, and whose HEAD descends from it only when `descends`. */
const git = (options: { readonly has: boolean; readonly descends: boolean }) => (args: readonly string[]) =>
  args[0] === 'remote'
    ? Effect.succeed('git@gitlab.com:acme/platform.git\n')
    : (args[0] === 'cat-file' ? options.has : options.descends)
      ? Effect.succeed('')
      : Effect.fail(new CliError({ message: `git ${args.join(' ')} failed` }))

const kitman = (
  args: readonly string[],
  fetch: typeof globalThis.fetch,
  options: { readonly clean?: boolean; readonly has?: boolean; readonly descends?: boolean } = {}
) =>
  Effect.gen(function* () {
    yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
    yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })

    return yield* runEffect([...args, '--team', 'platform', '--api-url', apiUrl]).pipe(
      withFetch(fetch),
      Effect.provideService(KitBuilder, build(options.clean ?? true)),
      Effect.provideService(Git, git({ has: options.has ?? true, descends: options.descends ?? true }))
    )
  })

const deploys = (requests: readonly Recorded[]) => requests.filter(request => request.path.endsWith('/deploy'))

describe('kitman deploy', () => {
  it.live('uploads the build and prints the plan as text without deploying', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        yield* kitman(['deploy', '--plan'], api.fetch, { clean: false })

        expect(api.requests.map(request => `${request.method} ${request.path}`)).toEqual([
          'GET /v1/workspaces/workspace-1/teams',
          `PUT /v1/workspaces/workspace-1/kit-bundles/${digest}`,
          `PUT /v1/workspaces/workspace-1/kit-bundles/${setupDigest}`,
          'POST /v1/workspaces/workspace-1/kits/plan'
        ])
        expect(api.requests[1]?.body).toEqual({ bundle: btoa('bundle') })
        expect(api.requests[2]?.body).toEqual({ bundle: btoa('{"files":{},"setup":{}}') })
        expect(api.requests[3]?.body).toMatchObject({ name: '@acme/loops', teamId: 'team-1', digest })
        expect(yield* logged).toBe(
          [
            '@acme/loops in Team platform, from version 1:',
            '  + loop release',
            '  ~ loop triage',
            '  - agent reviewer',
            '  + schedule weekly',
            '  = schedule nightly adopts Schedule schedule-1',
            '  drift: schedule nightly name is "Renamed", deployed as "Nightly", changed by user-2 at 2026-10-12T00:00:00.000Z',
            '  warning: Schedule "Old" still names loop old, which this deploy removes',
            '  warning: Secret GRAFANA_TOKEN has no value here, so Runs that read it are refused; kitman secret set GRAFANA_TOKEN'
          ].join('\n')
        )
      })
    )
  )

  it.live('prints the plan as JSON', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        yield* kitman(['deploy', '--plan', '--json'], api.fetch)

        expect(decodeJsonStringSync(yield* logged)).toEqual(plan)
      })
    )
  )

  it.live('deploys against the version it planned from', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        yield* kitman(['deploy'], api.fetch)

        expect(deploys(api.requests)[0]?.body).toMatchObject({ name: '@acme/loops', expectedVersion: 1 })
        expect(yield* logged).toContain('Deployed @acme/loops version 2 to Team platform')
      })
    )
  )

  it.live('refuses a dirty tree', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        expect(yield* failureMessage(kitman(['deploy'], api.fetch, { clean: false }))).toBe(
          'The working tree has uncommitted changes; commit them before deploying'
        )
        expect(api.requests.map(request => request.path)).toEqual(['/v1/workspaces/workspace-1/teams'])
      })
    )
  )

  it.live("refuses when HEAD does not descend from the current version's commit, or the commit is missing", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        expect(yield* failureMessage(kitman(['deploy'], api.fetch, { descends: false }))).toBe(
          'HEAD does not descend from old-commit, which version 1 was built from; rebase onto it or deploy from a descendant'
        )
        expect(yield* failureMessage(kitman(['deploy'], api.fetch, { has: false }))).toBe(
          'Version 1 was built from old-commit, which this clone does not have; fetch history (git fetch --unshallow) and deploy again'
        )
        expect(deploys(api.requests)).toEqual([])
      })
    )
  )

  it.live('refuses a plan with conflicts', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi({
          ...plan,
          conflicts: [{ kind: 'id_taken', resource: 'loop', id: 'triage', kit: 'other' }]
        })

        expect(yield* failureMessage(kitman(['deploy'], api.fetch))).toBe(
          '@acme/loops has conflicts and was not deployed'
        )
        expect(deploys(api.requests)).toEqual([])
      })
    )
  )
})

describe('kitman kit list|show|remove', () => {
  const installs = [
    { name: '@acme/research', owner: 'team', teamId: 'team-1', version: '1.1.0', pinnedVersion: '1.1.0' }
  ]

  const deployedApi = () => {
    const api = fakeApi()

    return {
      ...api,
      fetch: fakeFetch((url, init) => {
        const { pathname } = new URL(url)

        if (pathname === '/v1/workspaces/workspace-1/kits')
          return Response.json({
            items: [
              {
                name: '@acme/loops',
                layer: 'team',
                teamId: 'team-1',
                current: {
                  ...version(1, 'old-commit'),
                  provenance: { repository: 'acme/platform', commit: 'old-commit', clean: true }
                },
                loops: ['triage'],
                agents: ['reviewer']
              }
            ]
          })

        if (pathname === '/v1/workspaces/workspace-1/kit-installs' && (init?.method ?? 'GET') === 'GET')
          return Response.json({ items: installs })

        if (pathname === '/v1/workspaces/workspace-1/kit-installs/%40acme%2Fresearch' && init?.method === 'DELETE') {
          api.requests.push({ method: 'DELETE', path: pathname })

          return Response.json({ removed: '@acme/research' })
        }

        return api.fetch(url, init)
      })
    }
  }

  it.live('lists deployed and installed Kits together, each with its version and how it got there', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* kitman(['kit', 'list'], deployedApi().fetch)

        expect(yield* logged).toBe(
          [
            '@acme/loops  team  version 1  deployed from acme/platform',
            '@acme/research  team  1.1.0  installed from npm  pinned'
          ].join('\n')
        )
      })
    )
  )

  it.live('prints what removing a deployed Kit takes away, and removes it only with --yes', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = deployedApi()

        yield* kitman(['kit', 'remove', '@acme/loops'], api.fetch)
        expect(api.requests.some(request => request.method === 'DELETE')).toBe(false)
        expect(yield* logged).toContain(
          '  - loop triage\n  - agent reviewer\n  - schedule nightly\nRun again with --yes to remove @acme/loops'
        )

        const removing = deployedApi()
        yield* kitman(['kit', 'remove', '@acme/loops', '--yes'], removing.fetch)
        expect(yield* logged).toContain('Removed @acme/loops from Team platform')
        expect(removing.requests.at(-1)).toMatchObject({
          method: 'DELETE',
          path: '/v1/workspaces/workspace-1/kits/%40acme%2Floops'
        })
      })
    )
  )

  it.live('removes an installed Kit by its name', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = deployedApi()

        yield* kitman(['kit', 'remove', '@acme/research'], api.fetch)

        expect(yield* logged).toBe('Removed @acme/research from Team platform')
        expect(api.requests.filter(request => request.method === 'DELETE')).toEqual([
          { method: 'DELETE', path: '/v1/workspaces/workspace-1/kit-installs/%40acme%2Fresearch' }
        ])
      })
    )
  )

  it.live('names a Kit the Owner has neither deployed nor installed', () =>
    cliTest(() =>
      Effect.gen(function* () {
        expect(yield* failureMessage(kitman(['kit', 'remove', '@acme/missing'], deployedApi().fetch))).toBe(
          'Team platform has no Kit @acme/missing'
        )
      })
    )
  )

  it.live('knows no package command', () =>
    cliTest(() =>
      Effect.gen(function* () {
        expect(yield* failureMessage(kitman(['package', 'list'], fakeApi().fetch))).toContain(
          'Unknown command: package'
        )
      })
    )
  )
})

/** `kitman` in a CI job: no stored session or config, only the job's environment and flags. */
const inCi = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--workspace', 'workspace-1', '--api-url', apiUrl]).pipe(
    withFetch(fetch),
    Effect.provideService(KitBuilder, build(true)),
    Effect.provideService(Git, git({ has: true, descends: true }))
  )

describe('kitman deploy in CI', () => {
  it.live("authenticates with GitLab CI's KITMAN_ID_TOKEN and asks the API nothing else", () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const api = fakeApi()

          yield* inCi(['deploy'], api.fetch)

          expect(api.authorizations).toEqual([
            `/v1/workspaces/workspace-1/kit-bundles/${digest} Bearer gitlab-id-token `,
            `/v1/workspaces/workspace-1/kit-bundles/${setupDigest} Bearer gitlab-id-token `,
            '/v1/workspaces/workspace-1/kits/plan Bearer gitlab-id-token ',
            '/v1/workspaces/workspace-1/kits/deploy Bearer gitlab-id-token '
          ])
          expect(yield* logged).toContain("Deployed @acme/loops version 2 to the Deploy Binding's layer")
        }),
      { KITMAN_ID_TOKEN: 'gitlab-id-token' }
    )
  )

  it.live('requests a GitHub Actions ID token for the API URL', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const api = fakeApi()

          yield* inCi(['deploy', '--plan'], api.fetch)

          expect(api.authorizations).toEqual([
            `/token Bearer request-token ?api-version=2.0&audience=${encodeURIComponent(apiUrl)}`,
            `/v1/workspaces/workspace-1/kit-bundles/${digest} Bearer github-id-token `,
            `/v1/workspaces/workspace-1/kit-bundles/${setupDigest} Bearer github-id-token `,
            '/v1/workspaces/workspace-1/kits/plan Bearer github-id-token '
          ])
        }),
      {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://github.test/token?api-version=2.0',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token'
      }
    )
  )
})

describe('kitman deploy bind', () => {
  const signedIn = (args: readonly string[], fetch: typeof globalThis.fetch) =>
    Effect.gen(function* () {
      yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
      yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })

      return yield* inCi(args, fetch)
    })

  it.live("binds the checkout's repository, matched by its remote, and this Kit to a branch", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        yield* signedIn(['deploy', 'bind', '--branch', 'main'], api.fetch)

        expect(api.requests.at(-1)).toEqual({
          method: 'POST',
          path: '/v1/workspaces/workspace-1/deploy-bindings',
          body: { repoBindingId: 'repo-1', branch: 'main', kitName: '@acme/loops' }
        })
        expect(yield* logged).toBe('Bound acme/platform branch main to deploy @acme/loops to the Workspace (binding-1)')
      })
    )
  )

  it.live('requires a branch', () =>
    cliTest(() =>
      Effect.gen(function* () {
        expect(yield* failureMessage(signedIn(['deploy', 'bind'], fakeApi().fetch))).toBe(
          'deploy bind requires --branch <branch>'
        )
      })
    )
  )

  it.live('lists bindings and removes one', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = fakeApi()

        yield* signedIn(['deploy', 'bindings'], api.fetch)
        yield* signedIn(['deploy', 'unbind', 'binding-1'], api.fetch)

        expect(yield* logged).toBe(
          ['binding-1  @acme/loops  workspace  acme/platform main  by user-1', 'Removed Deploy Binding binding-1'].join(
            '\n'
          )
        )
        expect(api.requests.at(-1)).toMatchObject({
          method: 'DELETE',
          path: '/v1/workspaces/workspace-1/deploy-bindings/binding-1'
        })
      })
    )
  )
})

describe('kitman kit build', () => {
  it.live(
    'writes the bundle, each setup archive and the declarations, names them in package.json for npm publish, and reports each override',
    () =>
      cliTest(root =>
        Effect.gen(function* () {
          const kit = `${root}/acme-kit`

          yield* makeDir(kit)
          yield* writeText(`${kit}/package.json`, '{\n  "name": "@acme/loops",\n  "version": "1.0.0"\n}\n')
          yield* runEffect(['kit', 'build', kit, '--out', `${kit}/dist/kit`]).pipe(
            Effect.provideService(KitBuilder, () =>
              Effect.map(build(true)(), built => ({
                ...built,
                setupArchives: [...built.setupArchives, { digest: baseDigest, archive: baseArchive }],
                overrides: [{ what: 'skill' as const, name: 'research', winner: '@acme/loops', replaced: '@acme/base' }]
              }))
            )
          )

          const manifest = decodeJsonStringSync(yield* readText(`${kit}/package.json`))

          expect(manifest).toEqual({
            name: '@acme/loops',
            version: '1.0.0',
            kitman: {
              bundle: 'dist/kit/bundle.js',
              digest,
              protocolVersion: 1,
              declarations: 'dist/kit/declarations.json',
              setup: {
                [setupDigest]: `dist/kit/setup/${setupDigest}.json`,
                [baseDigest]: `dist/kit/setup/${baseDigest}.json`
              }
            }
          })
          expect(yield* readText(`${kit}/dist/kit/bundle.js`)).toBe('bundle')
          expect(decodeJsonStringSync(yield* readText(`${kit}/dist/kit/declarations.json`))).toEqual({
            loops: [],
            agents: {},
            carried: [{ name: '@acme/loops', version: '1.0.0', setup: setupDigest, loops: [], agents: [] }]
          })

          for (const recorded of [setupDigest, baseDigest])
            expect(digestSha256(yield* readText(`${kit}/dist/kit/setup/${recorded}.json`), 'hex')).toBe(recorded)
          expect(yield* logged).toContain('@acme/loops overrides skill research of @acme/base')
        })
      )
  )
  it.live('warns, naming the Loop and field, about each Input field with no description', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const kit = `${root}/acme-kit`

        const release = {
          id: 'release',
          title: 'Release',
          input: {
            type: 'object',
            properties: { tag: { type: 'string', description: 'The tag to release.' }, branch: { type: 'string' } },
            required: []
          },
          output: { type: 'object', properties: { reason: { type: 'string' } } },
          agents: {},
          checkout: 'none' as const,
          when: [],
          offers: [],
          capabilities: []
        }

        yield* makeDir(kit)
        yield* writeText(`${kit}/package.json`, '{\n  "name": "@acme/loops",\n  "version": "1.0.0"\n}\n')
        yield* runEffect(['kit', 'build', kit, '--out', `${kit}/dist/kit`]).pipe(
          Effect.provideService(KitBuilder, () =>
            Effect.map(build(true)(), built => ({
              ...built,
              declarations: { ...built.declarations, loops: [release] }
            }))
          )
        )

        const warnings = yield* loggedErrors

        expect(warnings).toContain('Loop release: Input field branch has no description')
        expect(warnings).not.toContain('field tag')
        expect(warnings).not.toContain('field reason')
      })
    )
  )
})

describe('kitman kit add|remove|pin|unpin|list', () => {
  const installed = { name: '@acme/research', owner: 'team', teamId: 'team-1', version: '1.1.0' }

  const refusal = '@acme/left-pad@1.0.0 is not a Kitman Kit: add `kitman kit build` to its prepack and publish again'

  const kitApi = () => {
    const requests: string[] = []

    const fetch = fakeFetch((url, init) => {
      const method = init?.method ?? 'GET'
      const { pathname, search } = new URL(url)
      const body = jsonBody(init)

      requests.push(`${method} ${pathname}${search}${body === undefined ? '' : ` ${JSON.stringify(body)}`}`)

      if (pathname === '/v1/workspaces/workspace-1/teams')
        return Response.json({
          items: [{ id: 'team-1', key: 'PLATFORM', name: 'platform', memberCount: 1, isMember: true }]
        })

      if (pathname === '/v1/workspaces/workspace-1/kits') return Response.json({ items: [] })

      if (method === 'POST' && body?.name === '@acme/left-pad')
        return Response.json({ error: { code: 'kit_install_refused', message: refusal } }, { status: 400 })

      if (method === 'GET')
        return Response.json({ items: [{ ...installed, problem: '@acme/research@1.2.0 declares schedules' }] })

      if (method === 'DELETE' && !pathname.endsWith('/pin')) return Response.json({ removed: '@acme/research' })

      return Response.json(method === 'PUT' ? { ...installed, pinnedVersion: '1.1.0' } : installed)
    })

    return { fetch, requests }
  }

  const kit = (args: readonly string[], fetch: typeof globalThis.fetch) =>
    Effect.gen(function* () {
      yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
      yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })

      return yield* runEffect(['kit', ...args, '--api-url', apiUrl]).pipe(withFetch(fetch))
    })

  it.live('adds to a Team or to the caller and prints the installed version', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = kitApi()

        yield* kit(['add', '@acme/research', '--team', 'platform'], api.fetch)
        yield* kit(['add', '@acme/research', '--me'], api.fetch)

        expect(api.requests.filter(request => request.startsWith('POST'))).toEqual([
          'POST /v1/workspaces/workspace-1/kit-installs {"name":"@acme/research","teamId":"team-1"}',
          'POST /v1/workspaces/workspace-1/kit-installs {"name":"@acme/research","me":true}'
        ])
        expect(yield* logged).toContain(
          'Added @acme/research@1.1.0 to Team platform\nAdded @acme/research@1.1.0 for you'
        )
      })
    )
  )

  it.live("fails with the API's refusal message", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = kitApi()
        const refused = yield* Effect.flip(kit(['add', '@acme/left-pad', '--team', 'platform'], api.fetch))

        expect(api.requests.filter(request => request.startsWith('POST'))).toEqual([
          'POST /v1/workspaces/workspace-1/kit-installs {"name":"@acme/left-pad","teamId":"team-1"}'
        ])
        expect(cliErrorLine(refused)).toBe(`Kitman addKitInstall failed with 400: ${refusal}`)
        expect(cliErrorJson(refused).error).toMatchObject({ code: 'kit_install_refused', message: refusal })
      })
    )
  )

  it.live('pins, unpins, lists and removes on the Owner named', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const api = kitApi()

        yield* kit(['pin', '@acme/research', '1.1.0', '--team', 'platform'], api.fetch)
        yield* kit(['unpin', '@acme/research', '--me'], api.fetch)
        yield* kit(['list', '--team', 'platform'], api.fetch)
        yield* kit(['remove', '@acme/research'], api.fetch)

        expect(api.requests.filter(request => !request.includes('/teams'))).toEqual([
          'PUT /v1/workspaces/workspace-1/kit-installs/%40acme%2Fresearch/pin?teamId=team-1 {"version":"1.1.0"}',
          'DELETE /v1/workspaces/workspace-1/kit-installs/%40acme%2Fresearch/pin?me=true',
          'GET /v1/workspaces/workspace-1/kits?teamId=team-1',
          'GET /v1/workspaces/workspace-1/kit-installs?teamId=team-1',
          'GET /v1/workspaces/workspace-1/kits',
          'GET /v1/workspaces/workspace-1/kit-installs',
          'DELETE /v1/workspaces/workspace-1/kit-installs/%40acme%2Fresearch'
        ])
        expect(yield* logged).toContain(
          [
            'Pinned @acme/research at 1.1.0 on Team platform',
            '@acme/research@1.1.0 follows latest for you',
            '@acme/research  team  1.1.0  installed from npm  follows latest  @acme/research@1.2.0 declares schedules',
            'Removed @acme/research from the Workspace'
          ].join('\n')
        )
      })
    )
  )
})
