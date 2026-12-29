import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { newTestKey } from '@kitman/application/secret-keyring-fixture'
import { createId, type RepoTokenPurpose } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { integrations, members, organizations, repoBindings, repoTokens, teamMembers, teams, users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { asc, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { HostResolver } from './services/forge-http'
import { ForgeTokens } from './services/forge-tokens.service'
import { RepoTokens } from './services/repo-tokens.service'
import { withFakeFetch } from './test/fake-fetch'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `repo-tokens-${process.pid}-${wallClockMillis()}-${createId()}`

const dayMs = 86_400_000

const older = 'gitlab.older.test'

const newer = 'gitlab.newer.test'

const updating = 'gitlab.updating.test'

const versions = new Map([
  [older, '18.11.2-ee'],
  [newer, '19.8.0-pre'],
  [updating, '18.11.2-ee']
])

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
          KITMAN_SECRET_KEYRING: newTestKey,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

const projects = new Map([
  ['acme/app', 1001],
  ['acme/hidden', 1002]
])

const agentNeeds = ['read_project', 'download_code', 'read_merge_request', 'create_work_item']

/** Tokens people made at GitLab, by value: what GitLab says of each. */
const personsTokens = new Map<string, object>(
  Object.entries({
    'person-fetch': { scopes: ['read_repository'], user_id: 1001 },
    'person-push': { scopes: ['write_repository'], user_id: 1001 },
    'person-elsewhere': { scopes: ['read_repository'], user_id: 1002 },
    'person-ended': { scopes: ['read_repository'], user_id: 1001, active: false, expires_at: '2020-01-01' },
    'person-fine-push': {
      scopes: ['granular'],
      granular_scopes: [{ access: 'selected_memberships', project_id: 1001, permissions: ['push_code'] }]
    },
    'person-agent': {
      scopes: ['granular'],
      granular_scopes: [{ access: 'selected_memberships', project_id: 1001, permissions: agentNeeds }]
    },
    'person-agent-short': {
      scopes: ['granular'],
      granular_scopes: [{ access: 'selected_memberships', project_id: 1001, permissions: agentNeeds.slice(0, 3) }]
    }
  })
)

/** A GitLab from before fine-grained tokens and one after, each with the same projects. */
const gitlab = withFakeFetch((url, init) => {
  const { hostname, pathname } = new URL(url)
  const path = decodeURIComponent(pathname.replace('/api/v4', ''))
  const token = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? ''

  if (path === '/version') return Response.json({ version: versions.get(hostname) })

  if (path === '/user') return Response.json({ id: 7, username: 'ada' })

  if (path === '/personal_access_tokens/self') {
    const persons = personsTokens.get(token)

    return persons === undefined
      ? Response.json({ message: '401 Unauthorized' }, { status: 401 })
      : Response.json({ id: 41, revoked: false, active: true, user_id: 7, expires_at: null, ...persons })
  }

  const bot = /^\/users\/(\d+)$/u.exec(path)?.[1]

  if (bot !== undefined) return Response.json({ username: `project_${bot}_bot_a1b2`, bot: true })

  if (path.endsWith('/hooks')) return Response.json({ id: 5 }, { status: 201 })

  if (path === '/user/personal_access_tokens')
    return Response.json({ message: 'Not permitted to create' }, { status: 422 })
  const project = projects.get(path.replace('/projects/', ''))

  return project === undefined
    ? Response.json({ message: '404 Not Found' }, { status: 404 })
    : Response.json({ id: project })
})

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
  const fetch = yield* FetchHttpClient.Fetch.pipe(gitlab.provide)

  const context = Context.add(
    Context.add(yield* Effect.context<never>(), FetchHttpClient.Fetch, fetch),
    HostResolver,
    yield* HostResolver.pipe(gitlab.provide)
  )

  // SAFETY: the stub covers the auth calls the routes under test make.
  return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
})

const started = Effect.runSync(Effect.cached(Effect.promise(() => runtime.runPromise(app))))

/** Every body the API answered a person with. */
const answers: string[] = []

const handled = (request: Request) =>
  Effect.gen(function* () {
    const api = yield* started
    const response = yield* Effect.promise(() => api.handle(request))
    answers.push(yield* Effect.promise(() => response.clone().text()))

    return response
  })

const as = (person: string) =>
  new KitmanEffectClient({
    baseUrl: 'https://api.kitman.test',
    headers: { authorization: `Bearer ${person}` },
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => Effect.runPromise(handled(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

const db = <A, E>(query: (db: KitmanDb['Service']) => Effect.Effect<A, E>) =>
  Effect.promise(() => runtime.runPromise(Effect.flatMap(KitmanDb, query)))

const announceDue = Effect.promise(() =>
  runtime.runPromise(Effect.flatMap(ForgeTokens, tokens => tokens.announceDue).pipe(gitlab.provide))
)

/** A Workspace of ada's, with bob its admin, whose repository `acme/app` is on `host`, connected with a token. */
const workspaceOn = (name: string, host: string) =>
  Effect.gen(function* () {
    const workspaceId = `${id}-${name}`
    const [ada, bob, mia] = [`${workspaceId}-ada`, `${workspaceId}-bob`, `${workspaceId}-mia`] as const
    const teamId = `${workspaceId}-team`
    const now = toDate(wallClockMillis())

    yield* db(client =>
      Effect.gen(function* () {
        yield* client.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })

        for (const [userId, role] of [
          [ada, 'owner'],
          [bob, 'admin'],
          [mia, 'member']
        ] as const) {
          yield* client.insert(users).values({ id: userId, name: userId, email: `${userId}@example.test` })
          yield* client
            .insert(members)
            .values({ id: `${userId}-member`, organizationId: workspaceId, userId, role, createdAt: now })
        }

        yield* client
          .insert(teams)
          .values({ id: teamId, organizationId: workspaceId, name: 'Hidden', visibility: 'private', createdAt: now })
        yield* seedTeam(client, { workspaceId, teamId, key: 'HID' })
        yield* client.insert(teamMembers).values({ id: `${ada}-team`, teamId, userId: ada, createdAt: now })
      })
    )

    const connectAt = (at: string) =>
      as(ada).connectForgeWithToken(workspaceId, {
        provider: 'gitlab',
        baseUrl: `https://${at}`,
        accessToken: 'connection-token'
      })

    const connection = yield* connectAt(host)

    const bind = (repository: string, team?: string) =>
      as(ada).createRepoBinding(workspaceId, {
        provider: 'gitlab',
        host,
        owner: 'acme',
        name: repository,
        defaultTargetBranch: 'main',
        ...(team === undefined ? undefined : { teamId: team })
      })

    const { id: repoBindingId } = yield* bind('app')

    return {
      workspaceId,
      teamId,
      ada,
      bob,
      mia,
      bind,
      repoBindingId,
      connectionId: connection.id,
      connectAt,
      connect: connectAt(host),
      runnerAccess: Effect.map(
        as(ada).listRepoBindings(workspaceId),
        ({ items }) => items.find(item => item.id === repoBindingId)?.runnerAccess
      ),
      connectionCall: (method: string, path: string) =>
        handled(
          new Request(`https://api.kitman.test/v1/workspaces/${workspaceId}/forge-connections${path}`, {
            method,
            headers: { authorization: `Bearer ${ada}` }
          })
        ),
      set: (purpose: RepoTokenPurpose, token: string, person: string = ada) =>
        as(person).setRepoToken(workspaceId, repoBindingId, purpose, { token }),
      setConnection: (values: Partial<typeof integrations.$inferInsert>) =>
        db(client => client.update(integrations).set(values).where(eq(integrations.id, connection.id)))
    }
  })

contract('Tokens people enter for GitLab repositories, over the API', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

  it.live(
    'keeps a token a member enters, lists it without the token, and never answers with it',
    () =>
      Effect.gen(function* () {
        const mine = yield* workspaceOn('entered', older)
        const api = as(mine.mia)

        const entered = yield* mine.set('fetch', 'person-fetch', mine.mia)

        expect(entered).toEqual({ purpose: 'fetch', enteredByUserId: mine.mia, enteredAt: expect.any(String) })
        expect(yield* api.listRepoTokens(mine.workspaceId, mine.repoBindingId)).toEqual({ items: [entered] })
        yield* api.listRepoBindings(mine.workspaceId)
        yield* mine.connectionCall('GET', '')

        expect(yield* api.removeRepoToken(mine.workspaceId, mine.repoBindingId, 'fetch')).toEqual({ removed: 'fetch' })
        expect(yield* Effect.flip(api.removeRepoToken(mine.workspaceId, mine.repoBindingId, 'fetch'))).toMatchObject({
          status: 404
        })
        expect(yield* api.listRepoTokens(mine.workspaceId, mine.repoBindingId)).toEqual({ items: [] })

        // A token that breaks the body's rules is not quoted back either.
        expect(yield* Effect.flip(mine.set('fetch', 'person-fetch and more'))).toMatchObject({ status: 400 })

        expect(answers.length).toBeGreaterThan(0)
        expect(answers.filter(answer => answer.includes('person-fetch'))).toEqual([])
      }),
    30_000
  )

  it.live(
    'refuses a token of another project, without the permission, or that has ended, each with its reason',
    () =>
      Effect.gen(function* () {
        const mine = yield* workspaceOn('refused', older)
        const theirs = yield* workspaceOn('refused-agent', newer)

        for (const [refusal, message] of [
          [mine.set('fetch', 'person-elsewhere'), 'not a project access token of acme/app'],
          [mine.set('push', 'person-fetch'), 'lacks write_repository'],
          [mine.set('fetch', 'person-ended'), 'has ended or was revoked'],
          [mine.set('agent', 'person-agent'), 'needs GitLab 19.2 or newer'],
          [theirs.set('agent', 'person-agent-short'), 'lacks Work Item: Create']
        ] as const) {
          const refused = yield* Effect.flip(refusal)

          expect(refused).toMatchObject({ status: 400 })
          expect(refused.message).toContain(message)
        }

        expect(yield* theirs.set('agent', 'person-agent')).toMatchObject({ purpose: 'agent' })
      }),
    30_000
  )

  it.live(
    'refuses an agent, and hides a repository of a private Team from who is not in it',
    () =>
      Effect.gen(function* () {
        const mine = yield* workspaceOn('who', older)
        const hidden = yield* mine.bind('hidden', mine.teamId)

        const byAgent = yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.flatMap(RepoTokens, tokens =>
              Effect.flip(
                tokens.set({
                  actor: {
                    actorType: 'delegated_agent',
                    actorId: 'agent-1',
                    delegatedByUserId: mine.ada,
                    toolName: 'x'
                  },
                  workspaceId: mine.workspaceId,
                  repoBindingId: mine.repoBindingId,
                  purpose: 'fetch',
                  token: Redacted.make('person-fetch')
                })
              )
            )
          )
        )

        expect(byAgent).toMatchObject({ status: 403 })
        expect(yield* Effect.flip(as(mine.bob).listRepoTokens(mine.workspaceId, hidden.id))).toMatchObject({
          status: 404
        })
      }),
    30_000
  )

  it.live(
    'answers with what each repository gives Runners: made, connection until its day, missing, then entered',
    () =>
      Effect.gen(function* () {
        const old = yield* workspaceOn('access-older', older)
        const recent = yield* workspaceOn('access-newer', newer)

        yield* old.setConnection({ runnerTokenNoticeDue: true })
        yield* announceDue

        expect(yield* recent.runnerAccess).toEqual({ state: 'made' })

        const [connection] = yield* db(client =>
          client.select().from(integrations).where(eq(integrations.id, old.connectionId))
        )

        expect(yield* old.runnerAccess).toEqual({
          state: 'connection',
          endsAt: connection?.runnerTokenGraceEndsAt?.toISOString()
        })

        yield* old.setConnection({ runnerTokenGraceEndsAt: toDate(wallClockMillis() - 1_000) })
        expect(yield* old.runnerAccess).toEqual({ state: 'missing', purposes: ['fetch', 'push'] })

        yield* old.set('fetch', 'person-fetch')
        expect(yield* old.runnerAccess).toEqual({ state: 'missing', purposes: ['push'] })

        yield* old.set('push', 'person-push')
        expect(yield* old.runnerAccess).toEqual({ state: 'entered' })

        yield* db(client =>
          client
            .update(repoTokens)
            .set({ endsAt: toDate(wallClockMillis() - 1_000) })
            .where(eq(repoTokens.repoBindingId, old.repoBindingId))
        )
        expect(yield* old.runnerAccess).toEqual({ state: 'missing', purposes: ['fetch', 'push'] })

        const refusedToPush = db(client =>
          client
            .update(repoBindings)
            .set({ runnerPushTokenRefusedAt: toDate(wallClockMillis()) })
            .where(eq(repoBindings.id, recent.repoBindingId))
        )

        yield* refusedToPush
        expect(yield* recent.runnerAccess).toEqual({ state: 'missing', purposes: ['push'] })

        yield* recent.set('push', 'person-fine-push')
        expect(yield* recent.runnerAccess).toEqual({ state: 'made' })

        yield* as(recent.ada).removeRepoToken(recent.workspaceId, recent.repoBindingId, 'push')
        expect(yield* recent.runnerAccess).toEqual({ state: 'missing', purposes: ['push'] })

        yield* recent.connect
        yield* announceDue
        expect(yield* recent.runnerAccess).toEqual({ state: 'made' })
      }),
    30_000
  )

  it.live(
    'answers made once an older GitLab was updated to one that makes tokens',
    () =>
      Effect.gen(function* () {
        const mine = yield* workspaceOn('updated', updating)

        yield* announceDue
        expect(yield* mine.runnerAccess).toEqual({ state: 'missing', purposes: ['fetch', 'push'] })

        versions.set(updating, '19.8.0-pre')
        yield* announceDue
        expect(yield* mine.runnerAccess).toEqual({ state: 'made' })
      }),
    30_000
  )

  it.live(
    'gives every connection in use at the host the same 30 days, and one made anew none',
    () =>
      Effect.gen(function* () {
        const mine = yield* workspaceOn('grace', older)
        const second = `${mine.connectionId}-second`

        const rows = db(client =>
          client
            .select()
            .from(integrations)
            .where(eq(integrations.workspaceId, mine.workspaceId))
            .orderBy(asc(integrations.createdAt))
        )

        yield* mine.setConnection({ runnerTokenNoticeDue: true })
        const [first] = yield* rows

        if (first === undefined) return yield* new TestFailure({ message: 'expected the connection' })
        yield* db(client =>
          client.insert(integrations).values({
            ...first,
            id: second,
            connectionKey: 'second',
            createdAt: toDate(first.createdAt.getTime() + 1_000)
          })
        )
        yield* announceDue

        const endsAt = (yield* rows)[0]?.runnerTokenGraceEndsAt

        expect(endsAt).toBeInstanceOf(Date)
        expect((yield* rows).map(row => [row.runnerTokenNoticeDue, row.runnerTokenGraceEndsAt])).toEqual([
          [false, endsAt],
          [false, endsAt]
        ])

        yield* mine.connect
        yield* announceDue
        expect((yield* rows)[0]?.runnerTokenGraceEndsAt).toEqual(endsAt)

        yield* mine.connectionCall('DELETE', `/${mine.connectionId}`)
        expect(yield* mine.runnerAccess).toEqual({ state: 'connection', endsAt: endsAt?.toISOString() })

        yield* mine.connect
        yield* announceDue
        expect((yield* rows)[0]?.runnerTokenGraceEndsAt).toBeNull()
        expect(yield* mine.runnerAccess).toEqual({ state: 'missing', purposes: ['fetch', 'push'] })

        // The same account id at another host takes the connection's row.
        yield* mine.setConnection({ runnerTokenNoticeDue: true, runnerTokenGraceEndsAt: endsAt ?? null })
        yield* mine.connectAt(newer)
        expect((yield* rows)[0]).toMatchObject({ runnerTokenNoticeDue: false, runnerTokenGraceEndsAt: null })
      }),
    30_000
  )

  it.live(
    'tells the owner and admins once which repositories need tokens, naming none a person may not see',
    () =>
      Effect.gen(function* () {
        const mine = yield* workspaceOn('told', older)
        yield* mine.bind('hidden', mine.teamId)
        yield* mine.setConnection({ runnerTokenNoticeDue: true })

        yield* announceDue
        yield* announceDue

        const told = (person: string) =>
          Effect.map(as(person).listInbox(mine.workspaceId), ({ items }) =>
            items.flatMap(item => item.notifications).filter(entry => entry.kind === 'forge_tokens_needed')
          )

        const [toAda, ...moreToAda] = yield* told(mine.ada)
        const [toBob] = yield* told(mine.bob)

        expect(moreToAda).toEqual([])
        expect(toAda).toMatchObject({
          title: `Runners need tokens for ${older}`,
          link: '/settings/forges',
          payload: { repositories: ['acme/app', 'acme/hidden'] }
        })
        expect(toAda?.body).toContain('kitman repo token set')
        expect(Date.parse(toAda?.payload.endsAt ?? '') - wallClockMillis()).toBeGreaterThan(30 * dayMs - 60_000)
        expect(toBob?.payload).toMatchObject({ repositories: ['acme/app'], moreRepositories: 1 })
        expect(toBob?.body).not.toContain('acme/hidden')
        expect(yield* told(mine.mia)).toEqual([])
      }),
    30_000
  )

  it.live(
    "tells a private Team's members of its repositories when no owner or admin is one of them",
    () =>
      Effect.gen(function* () {
        const mine = yield* workspaceOn('told-team', older)
        yield* mine.bind('hidden', mine.teamId)
        yield* db(client =>
          client.update(teamMembers).set({ userId: mine.mia }).where(eq(teamMembers.teamId, mine.teamId))
        )
        yield* mine.setConnection({ runnerTokenNoticeDue: true })
        yield* announceDue

        const told = (person: string) =>
          Effect.map(as(person).listInbox(mine.workspaceId), ({ items }) =>
            items
              .flatMap(item => item.notifications)
              .filter(entry => entry.kind === 'forge_tokens_needed')
              .map(entry => entry.payload)
          )

        expect(yield* told(mine.mia)).toEqual([
          { host: older, repositories: ['acme/hidden'], endsAt: expect.any(String) }
        ])
        expect(yield* told(mine.ada)).toMatchObject([{ repositories: ['acme/app'], moreRepositories: 1 }])
      }),
    30_000
  )

  it.live(
    'forgets the tokens of a repository that is removed, and of a connection that is disconnected',
    () =>
      Effect.gen(function* () {
        const mine = yield* workspaceOn('forgotten', older)

        const kept = db(client =>
          client.select({ id: repoTokens.id }).from(repoTokens).where(eq(repoTokens.workspaceId, mine.workspaceId))
        )

        yield* mine.set('fetch', 'person-fetch')
        yield* as(mine.ada).removeRepoBinding(mine.workspaceId, mine.repoBindingId)
        expect(yield* kept).toEqual([])

        const other = yield* mine.bind('hidden')
        yield* as(mine.ada).setRepoToken(mine.workspaceId, other.id, 'fetch', { token: 'person-elsewhere' })
        expect(yield* kept).toHaveLength(1)

        yield* mine.connectionCall('DELETE', `/${mine.connectionId}`)
        expect(yield* kept).toEqual([])
      }),
    30_000
  )
})
