import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, recordSizes } from '@kitman/application'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  repoBindings,
  runners,
  runnerWorkspaceAttachments,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { RunnerHeaders, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = createId()

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

/** Sign-in stubbed: `Bearer <user id>` is that person, and `Bearer agent:<id>` that agent. */
const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: ({ headers }: { readonly headers: Headers }) => {
      const agentId = headers.get('authorization')?.match(/^Bearer agent:(.+)$/)?.[1]

      return Promise.resolve(agentId === undefined ? null : { agent: { id: agentId, mode: 'autonomous' } })
    }
  }
}

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const context = yield* Effect.context<never>()

          // SAFETY: the stub covers the auth calls the routes under test make.
          return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
        })
      )
    )
  )
)

const client = (headers: Record<string, string>) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers,
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

const as = (userId: string) => client({ authorization: `Bearer ${userId}` })

/**
 * Ada's personal Runner, attached to a second Workspace she is a member of. Her Workspace holds an open repository and a
 * private Team's, of which only she is a member; its admin is no member of the second Workspace.
 */
const seedSizedRunner = Effect.gen(function* () {
  const key = `${id}-${createId()}`
  const home = `${key}-home`
  const attached = `${key}-attached`
  const ada = `${key}-ada`
  const admin = `${key}-admin`
  const member = `${key}-member`
  const runnerId = `${key}-runner`
  const privateTeam = `${key}-team`
  const repositories = { open: `${key}-open`, secret: `${key}-secret`, elsewhere: `${key}-elsewhere` }
  const now = toDate(wallClockMillis())
  const at = { createdAt: now, updatedAt: now }

  yield* inApp(
    Effect.gen(function* () {
      const db = yield* KitmanDb

      for (const workspaceId of [home, attached])
        yield* db.insert(organizations).values({ id: workspaceId, name: key, slug: workspaceId, createdAt: now })

      for (const userId of [ada, admin, member])
        yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.test` })

      for (const [workspaceId, userId, role] of [
        [home, ada, 'member'],
        [home, admin, 'admin'],
        [home, member, 'member'],
        [attached, ada, 'member']
      ] as const)
        yield* db
          .insert(members)
          .values({ id: `${workspaceId}-${userId}`, organizationId: workspaceId, userId, role, createdAt: now })
      yield* db
        .insert(teams)
        .values({ id: privateTeam, organizationId: home, name: privateTeam, visibility: 'private', ...at })
      yield* db
        .insert(teamMembers)
        .values({ id: `${privateTeam}-ada`, teamId: privateTeam, userId: ada, createdAt: now })

      for (const [repoBindingId, workspaceId, teamId] of [
        [repositories.open, home, null],
        [repositories.secret, home, privateTeam],
        [repositories.elsewhere, attached, null]
      ] as const)
        yield* db.insert(repoBindings).values({
          id: repoBindingId,
          workspaceId,
          teamId,
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: repoBindingId,
          defaultTargetBranch: 'main',
          ...at
        })
      yield* db.insert(agentHosts).values({ id: `${runnerId}-host`, status: 'active', ...at })
      yield* db.insert(agents).values({
        id: `${runnerId}-agent`,
        name: 'runner',
        hostId: `${runnerId}-host`,
        status: 'active',
        mode: 'autonomous',
        publicKey: '{}',
        ...at
      })
      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId: home,
        agentIdentityId: `${runnerId}-agent`,
        scopeKind: 'personal',
        ownerUserId: ada,
        createdByUserId: ada,
        teamAccessMode: 'all',
        credentialProvisionedAt: now,
        name: 'laptop',
        status: 'active',
        capabilitiesJson: {
          harnesses: [],
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: []
        },
        ...at
      })
      yield* db.insert(runnerWorkspaceAttachments).values({ runnerId, workspaceId: attached, createdAt: now })

      yield* recordSizes(db, {
        runnerId,
        workspaceIds: [home, attached],
        sizes: Object.values(repositories).map(repoBindingId => ({
          id: createId(),
          environment: 'environment-1',
          repoBindingId,
          workUnitId: 'unit-1',
          work: { kind: 'check' as const, check: 'test' },
          peakMemoryMib: 1000,
          cpuMillis: 60_000,
          durationMillis: 60_000,
          partial: false,
          endedAt: now.toISOString()
        }))
      })
    })
  )

  return { runnerId, ada, admin, member, repositories }
})

contract('Runner sizes on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

  it.effect('a person sees what the Runner learned of the repositories they may read, and of no other', () =>
    Effect.gen(function* () {
      const { runnerId, ada, admin, repositories } = yield* seedSizedRunner

      const shownTo = (person: string) =>
        Effect.map(
          as(person).listRunnerSizes(runnerId),
          ({ items }) => new Set(items.map(item => item.repository?.repoBindingId))
        )

      expect(yield* shownTo(ada)).toEqual(new Set(Object.values(repositories)))
      expect(yield* shownTo(admin)).toEqual(new Set([repositories.open]))
      expect((yield* as(admin).listRunnerSizes(runnerId)).items).toEqual([
        {
          repository: { repoBindingId: repositories.open, host: 'github.com', owner: 'acme', name: repositories.open },
          work: { kind: 'check', check: 'test' },
          sizes: 1,
          expected: { memoryMib: 6144, cores: 3, durationMillis: 1_800_000 },
          highest: { memoryMib: 1000, cores: 1, durationMillis: 60_000 }
        }
      ])
    })
  )

  it.effect('the Runner itself sees all it learned, also in a Workspace its owner attached it to', () =>
    Effect.gen(function* () {
      const { runnerId, repositories } = yield* seedSizedRunner

      const { items } = yield* client({
        authorization: `Bearer agent:${runnerId}-agent`,
        [RunnerHeaders.runnerId]: runnerId,
        [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion)
      }).listRunnerSizes(runnerId)

      expect(new Set(items.map(item => item.repository?.repoBindingId))).toEqual(new Set(Object.values(repositories)))
    })
  )

  it.effect("another member may not read a personal Runner's sizes", () =>
    Effect.gen(function* () {
      const { runnerId, member } = yield* seedSizedRunner

      expect((yield* as(member).listRunnerSizes(runnerId).pipe(Effect.flip)).status).toBe(403)
    })
  )
})
