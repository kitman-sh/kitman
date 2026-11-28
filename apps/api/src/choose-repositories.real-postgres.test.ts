import { describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId, type ForgeConnectionWrite } from '@kitman/core'
import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, repoBindings, teams, users } from '@kitman/db'
import { seedTeam } from '@kitman/db/test-tasks'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, eq, inArray } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { HostResolver } from './services/forge-http'
import { withFakeFetch } from './test/fake-fetch'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `choose-repositories-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const existingTeamId = `${id}-team`

const ada = `${id}-ada`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'https://api.kitman.test',
          KITMAN_WEB_URL: 'https://kitman.test',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

type Repository = {
  readonly owner: string
  readonly name: string
  readonly branch: string
  readonly files: { readonly [file: string]: string }
}

const manifest = (scripts: { readonly [name: string]: string }) => encodeJsonStringSync({ name: 'app', scripts })

const githubRepositories: Repository[] = [
  {
    owner: 'acme',
    name: 'web',
    branch: 'main',
    files: { 'package.json': manifest({ dev: 'vite', lint: 'oxlint', test: 'vitest' }), 'bun.lock': '' }
  },
  { owner: 'acme', name: 'api', branch: 'trunk', files: { 'package.json': manifest({ typecheck: 'tsc' }) } },
  { owner: 'acme', name: 'docs', branch: 'main', files: { 'README.md': '# Docs' } },
  ...Array.from({ length: 98 }, (_, index) => ({ owner: 'acme', name: `filler-${index}`, branch: 'main', files: {} }))
]

const gitlabRepositories: Repository[] = [
  {
    owner: 'acme/group',
    name: 'web',
    branch: 'main',
    files: { 'package.json': manifest({ check: 'biome check' }), 'pnpm-lock.yaml': '' }
  },
  { owner: 'acme/group', name: 'api', branch: 'develop', files: {} }
]

/** Projects reached through group membership only, so the membership listing above does not show them. */
const groupRepositories: Repository[] = [
  { owner: 'acme/platform', name: 'app', branch: 'main', files: { 'package.json': manifest({ test: 'vitest' }) } },
  { owner: 'acme/platform/tools', name: 'cli', branch: 'main', files: {} },
  ...Array.from({ length: 201 }, (_, index) => ({ owner: 'acme/huge', name: `p-${index}`, branch: 'main', files: {} }))
]

const groups = [
  { id: 1, full_path: 'acme/platform', full_name: 'Acme / Platform' },
  { id: 2, full_path: 'acme/platform/tools', full_name: 'Acme / Platform / Tools' },
  { id: 3, full_path: 'acme/huge', full_name: 'Acme / Huge' }
]

const base64 = (text: string) => Buffer.from(text).toString('base64')

/** GitHub.com for installation 42 of the deployment's App, and GitLab.com for the token `gitlab-token`. */
const forges = (() => {
  const hooks: { readonly project: string; readonly url: string }[] = []

  const fake = withFakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const authorization = new Headers(init?.headers).get('authorization')
    const { pathname, searchParams } = new URL(url)
    const page = Number(searchParams.get('page') ?? '1')
    const perPage = Number(searchParams.get('per_page') ?? '100')

    /** One page of `items`, linking the next as both forges do. */
    const paged = <A>(items: readonly A[], body: (slice: readonly A[]) => object = slice => slice) => {
      const next = new URL(url)
      next.searchParams.set('page', `${page + 1}`)

      return Response.json(body(items.slice((page - 1) * perPage, page * perPage)), {
        headers: page * perPage < items.length ? { link: `<${next}>; rel="next"` } : {}
      })
    }

    if (url.startsWith('https://api.github.com/')) {
      if (pathname === '/app/installations/42/access_tokens' && method === 'POST')
        return Response.json({
          token: 'github-token',
          expires_at: toDate(wallClockMillis() + 3_600_000).toISOString(),
          permissions: { contents: 'read', pull_requests: 'write' }
        })

      if (authorization !== 'Bearer github-token') return Response.json({ message: 'Bad credentials' }, { status: 401 })

      const github = (repository: Repository) => ({
        id: githubRepositories.indexOf(repository) + 1,
        name: repository.name,
        full_name: `${repository.owner}/${repository.name}`,
        owner: { login: repository.owner },
        html_url: `https://github.com/${repository.owner}/${repository.name}`,
        default_branch: repository.branch
      })

      if (pathname === '/installation/repositories')
        return paged(githubRepositories.map(github), repositories => ({
          total_count: githubRepositories.length,
          repositories
        }))

      const [, owner, name, rest] = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/u.exec(pathname) ?? []
      const repository = githubRepositories.find(entry => entry.owner === owner && entry.name === name)

      if (repository === undefined) return Response.json({ message: 'Not Found' }, { status: 404 })

      if (rest === undefined) return Response.json(github(repository))

      if (rest === `/git/trees/${repository.branch}`)
        return Response.json({
          sha: 't'.repeat(40),
          tree: Object.keys(repository.files).map(file => ({ path: file, type: 'blob' })),
          truncated: false
        })

      if (searchParams.get('ref') !== repository.branch) return Response.json({ message: 'No ref' }, { status: 404 })

      const file = repository.files[rest.replace('/contents/', '')]

      return file === undefined
        ? Response.json({ message: 'Not Found' }, { status: 404 })
        : Response.json({ type: 'file', encoding: 'base64', content: base64(file) })
    }

    if (url.startsWith('https://gitlab.com/api/v4/')) {
      if (authorization !== 'Bearer gitlab-token')
        return Response.json({ message: '401 Unauthorized' }, { status: 401 })

      const gitlab = (repository: Repository) => ({
        id: [...gitlabRepositories, ...groupRepositories].indexOf(repository) + 500,
        path: repository.name,
        path_with_namespace: `${repository.owner}/${repository.name}`,
        namespace: { full_path: repository.owner },
        web_url: `https://gitlab.com/${repository.owner}/${repository.name}`,
        default_branch: repository.branch
      })

      if (pathname === '/api/v4/projects') return paged(gitlabRepositories.map(gitlab))

      if (pathname === '/api/v4/groups') return paged(groups)

      const [, group] = /^\/api\/v4\/groups\/([^/]+)\/projects$/u.exec(pathname) ?? []

      if (group !== undefined) {
        const path = decodeURIComponent(group)

        const inGroup = groupRepositories.filter(
          entry =>
            entry.owner === path ||
            (searchParams.get('include_subgroups') === 'true' && entry.owner.startsWith(`${path}/`))
        )

        return paged(inGroup.map(gitlab))
      }

      const [, project, rest] = /^\/api\/v4\/projects\/([^/]+)(\/.*)?$/u.exec(pathname) ?? []

      const repository = [...gitlabRepositories, ...groupRepositories].find(
        entry => encodeURIComponent(`${entry.owner}/${entry.name}`) === project
      )

      if (repository === undefined) return Response.json({ message: '404 Project Not Found' }, { status: 404 })

      if (rest === undefined) return Response.json(gitlab(repository))

      if (rest === '/hooks' && method === 'POST') {
        hooks.push({ project: `${repository.owner}/${repository.name}`, url })

        return Response.json({ id: hooks.length }, { status: 201 })
      }

      if (searchParams.get('ref') !== repository.branch)
        return Response.json({ message: '404 Tree Not Found' }, { status: 404 })

      if (rest === '/repository/tree')
        return Response.json(Object.keys(repository.files).map(file => ({ path: file, name: file, type: 'blob' })))

      const file = repository.files[decodeURIComponent(rest.replace('/repository/files/', ''))]

      return file === undefined
        ? Response.json({ message: '404 File Not Found' }, { status: 404 })
        : Response.json({ encoding: 'base64', content: base64(file) })
    }

    return new Response('not faked', { status: 500 })
  })

  return { hooks, fake }
})()

/** Sign-in stubbed: the bearer token is the person's id. */
const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: () => Promise.resolve(null)
  }
}

const app = Effect.gen(function* () {
  const fetch = yield* FetchHttpClient.Fetch.pipe(forges.fake.provide)

  // The forge's host resolves as the fake says, never through a DNS the test may not have.
  const context = Context.add(
    Context.add(yield* Effect.context<never>(), FetchHttpClient.Fetch, fetch),
    HostResolver,
    yield* HostResolver.pipe(forges.fake.provide)
  )

  // SAFETY: the stub covers the auth calls the routes under test make.
  return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
})

const started = Effect.runSync(Effect.cached(Effect.promise(() => runtime.runPromise(app))))

const handle = (request: Request) => Effect.runPromise(started).then(api => api.handle(request))

const asAda = new KitmanEffectClient({
  baseUrl: 'https://api.kitman.test',
  headers: { authorization: `Bearer ${ada}` },
  fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init)), {
    preconnect: () => {}
  })
})

const db = <A, E>(query: (db: KitmanDb['Service']) => Effect.Effect<A, E>) =>
  Effect.promise(() => runtime.runPromise(Effect.flatMap(KitmanDb, query)))

const send = (method: string, path: string, body?: ForgeConnectionWrite) =>
  Effect.promise(() =>
    handle(
      new Request(`https://api.kitman.test/v1/workspaces/${workspaceId}${path}`, {
        method,
        headers: { authorization: `Bearer ${ada}`, 'content-type': 'application/json' },
        ...(body === undefined ? undefined : { body: encodeUnknownJsonStringSync(body) })
      })
    ).then(response => response.json())
  )

/** Pastes the connection's credentials and tests them, as the settings page does. */
const connect = (body: ForgeConnectionWrite) =>
  Effect.gen(function* () {
    const connection = yield* send('PUT', '/forge-connections', body)
    const tested = yield* send('POST', `/forge-connections/${connection.id}/test`)

    expect(tested.status).toBe('connected')

    return `${tested.id}`
  })

const checks = (repoBindingId: string) =>
  Effect.map(asAda.listApprovedVerifications(workspaceId, repoBindingId), ({ items }) =>
    items.map(({ name, command }) => ({ name, command }))
  )

contract('Choosing repositories on real PostgreSQL', () => {
  it.live(
    'lists what a connection reaches, then binds the chosen repositories into the Workspace or one Team with their branches, verifications and webhooks',
    () =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())

        yield* db(client =>
          Effect.gen(function* () {
            yield* client
              .insert(organizations)
              .values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
            yield* client.insert(users).values({ id: ada, name: 'ada', email: `${ada}@example.test` })
            yield* client
              .insert(members)
              .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now })
            yield* seedTeam(client, { workspaceId, teamId: existingTeamId, key: 'PLA', name: 'Platform' })
          })
        )

        const pair = yield* Effect.promise(() =>
          crypto.subtle.generateKey(
            {
              name: 'RSASSA-PKCS1-v1_5',
              modulusLength: 2048,
              publicExponent: new Uint8Array([1, 0, 1]),
              hash: 'SHA-256'
            },
            true,
            ['sign']
          )
        )

        const pkcs8 = yield* Effect.promise(() => crypto.subtle.exportKey('pkcs8', pair.privateKey))
        const privateKey = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64')}\n-----END PRIVATE KEY-----`

        const github = yield* connect({
          provider: 'github',
          host: 'github.com',
          authKind: 'github_app',
          appId: '7',
          installationId: '42',
          privateKey
        })

        const firstPage = yield* asAda.listForgeRepositories(workspaceId, github)

        expect(firstPage.items).toHaveLength(100)
        expect(firstPage.nextPage).toBe(2)
        expect(firstPage.items[0]).toMatchObject({
          name: 'web',
          fullPath: 'acme/web',
          defaultTargetBranch: 'main',
          bound: false
        })
        expect(yield* asAda.listForgeRepositories(workspaceId, github, 2)).toEqual({
          items: [expect.objectContaining({ fullPath: 'acme/filler-97' })]
        })

        const intoWorkspace = yield* asAda.bindForgeRepositories(workspaceId, github, {
          repositories: ['acme/web', 'acme/api']
        })

        expect(
          intoWorkspace.bound.map(binding => [binding.owner, binding.name, binding.defaultTargetBranch, binding.teamId])
        ).toEqual([
          ['acme', 'web', 'main', undefined],
          ['acme', 'api', 'trunk', undefined]
        ])
        expect(intoWorkspace.alreadyBound).toEqual([])

        const [web, api] = intoWorkspace.bound

        expect(yield* checks(web?.id ?? '')).toEqual([
          { name: 'lint', command: 'bun run lint' },
          { name: 'test', command: 'bun run test' }
        ])
        expect(yield* checks(api?.id ?? '')).toEqual([{ name: 'typecheck', command: 'npm run typecheck' }])

        const again = yield* asAda.bindForgeRepositories(workspaceId, github, {
          repositories: ['acme/docs', 'acme/web'],
          teamId: existingTeamId
        })

        expect(again.bound.map(binding => [binding.name, binding.teamId])).toEqual([['docs', existingTeamId]])
        expect(again.alreadyBound).toEqual([web])
        expect((yield* asAda.getTeamDeliverySettings(existingTeamId)).defaultRepoBindingId).toBe(again.bound[0]?.id)
        expect(
          (yield* asAda.listForgeRepositories(workspaceId, github)).items
            .filter(repository => repository.bound)
            .map(repository => repository.fullPath)
        ).toEqual(['acme/web', 'acme/api', 'acme/docs'])

        const gitlab = yield* connect({
          provider: 'gitlab',
          host: 'gitlab.com',
          authKind: 'gitlab_personal_access_token',
          accessToken: 'gitlab-token',
          scopes: ['api']
        })

        expect((yield* asAda.listForgeRepositories(workspaceId, gitlab)).items.map(item => item.fullPath)).toEqual([
          'acme/group/web',
          'acme/group/api'
        ])

        const intoExisting = yield* asAda.bindForgeRepositories(workspaceId, gitlab, {
          repositories: ['acme/group/web', 'acme/group/api'],
          teamId: existingTeamId
        })

        expect(
          intoExisting.bound.map(binding => [binding.owner, binding.name, binding.defaultTargetBranch, binding.webhook])
        ).toEqual([
          ['acme/group', 'web', 'main', { status: 'active' }],
          ['acme/group', 'api', 'develop', { status: 'active' }]
        ])
        expect(forges.hooks.map(hook => hook.project)).toEqual(['acme/group/web', 'acme/group/api'])
        expect(yield* checks(intoExisting.bound[0]?.id ?? '')).toEqual([{ name: 'check', command: 'pnpm run check' }])
        expect(yield* checks(intoExisting.bound[1]?.id ?? '')).toEqual([])
        expect((yield* asAda.getTeamDeliverySettings(existingTeamId)).defaultRepoBindingId).toBe(again.bound[0]?.id)

        const workspaceTeams = yield* db(client =>
          client.select({ name: teams.name }).from(teams).where(eq(teams.organizationId, workspaceId))
        )

        expect(workspaceTeams.map(team => team.name)).toEqual(['Platform'])
      }),
    30_000
  )

  it.live(
    'lists the GitLab groups a connection reaches and binds every project a chosen group holds, subgroups included',
    () =>
      Effect.gen(function* () {
        const connections = yield* send('GET', '/forge-connections')

        const connectionOf = (provider: string) =>
          `${connections.items.find((connection: { provider: string }) => connection.provider === provider)?.id}`

        const gitlab = connectionOf('gitlab')
        const github = connectionOf('github')

        expect(yield* asAda.listForgeGroups(workspaceId, gitlab)).toEqual({
          items: [
            { fullPath: 'acme/platform', name: 'Acme / Platform' },
            { fullPath: 'acme/platform/tools', name: 'Acme / Platform / Tools' },
            { fullPath: 'acme/huge', name: 'Acme / Huge' }
          ]
        })
        expect(yield* asAda.listForgeGroups(workspaceId, github)).toEqual({ items: [] })

        const chosen = yield* asAda.bindForgeRepositories(workspaceId, gitlab, {
          repositories: ['acme/group/web', 'acme/platform/app'],
          groups: ['acme/platform']
        })

        expect(chosen.bound.map(binding => `${binding.owner}/${binding.name}`)).toEqual([
          'acme/platform/app',
          'acme/platform/tools/cli'
        ])
        expect(chosen.alreadyBound.map(binding => `${binding.owner}/${binding.name}`)).toEqual(['acme/group/web'])
        expect(yield* checks(chosen.bound[0]?.id ?? '')).toEqual([{ name: 'test', command: 'npm run test' }])

        const tooMany = yield* Effect.flip(
          asAda.bindForgeRepositories(workspaceId, gitlab, {
            repositories: [],
            groups: ['acme/huge']
          })
        )

        expect(tooMany.status).toBe(400)

        const nothing = yield* Effect.flip(asAda.bindForgeRepositories(workspaceId, gitlab, { repositories: [] }))

        expect(nothing.status).toBe(400)
      }),
    30_000
  )

  it.live('refuses a repository the connection does not reach before binding any', () =>
    Effect.gen(function* () {
      const connections = yield* send('GET', '/forge-connections')
      const github = connections.items.find((connection: { provider: string }) => connection.provider === 'github')

      const refused = yield* Effect.flip(
        asAda.bindForgeRepositories(workspaceId, github.id, {
          repositories: ['acme/filler-5', 'acme/missing']
        })
      )

      expect(refused.status).toBeGreaterThanOrEqual(400)

      const named = yield* db(client =>
        client
          .select({ id: repoBindings.id })
          .from(repoBindings)
          .where(and(eq(repoBindings.workspaceId, workspaceId), inArray(repoBindings.name, ['filler-5', 'missing'])))
      )

      expect(named).toEqual([])
    })
  )
})
