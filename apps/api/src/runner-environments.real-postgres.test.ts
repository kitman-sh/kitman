import * as BunServices from '@effect/platform-bun/BunServices'
import { beforeAll, describe, expect, it } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime'
import { KitmanDb } from '@kitman/application'
import { createId, type ReportedEnvironmentEnd, type ReportedUnclaimedEnvironment } from '@kitman/core'
import { decodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  repoBindings,
  runners,
  runs,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { RunnerService } from './services/runner.service'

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

/** This API on a port of its own, as the SDK and the CLI reach it. */
const served = Effect.gen(function* () {
  const api = yield* started

  const server = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: request => api.handle(request) })),
    server => Effect.promise(() => server.stop(true))
  )

  return server.url.origin
})

/** Ada's personal Runner, a Run it worked on a day ago, and Bob, who is only a member of her Workspace. */
const seedRunner = Effect.gen(function* () {
  const key = `${id}-${createId()}`
  const [workspaceId, ada, bob, runnerId] = [`${key}-home`, `${key}-ada`, `${key}-bob`, `${key}-runner`]
  const agentId = `${runnerId}-agent`
  const now = toDate(wallClockMillis())
  const began = toDate(wallClockMillis() - 86_400_000)
  const at = { createdAt: now, updatedAt: now }

  yield* inApp(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      yield* db.insert(organizations).values({ id: workspaceId, name: key, slug: workspaceId, createdAt: now })

      for (const userId of [ada, bob]) {
        yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.test` })
        yield* db.insert(members).values({
          id: `${workspaceId}-${userId}`,
          organizationId: workspaceId,
          userId,
          role: 'member',
          createdAt: now
        })
      }

      yield* db.insert(agentHosts).values({ id: `${runnerId}-host`, status: 'active', ...at })
      yield* db.insert(agents).values({
        id: agentId,
        name: 'runner',
        hostId: `${runnerId}-host`,
        status: 'active',
        mode: 'autonomous',
        publicKey: '{}',
        ...at
      })
      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId: agentId,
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
      yield* db.insert(runs).values({
        id: key,
        workspaceId,
        loopId: 'build',
        resourceVersion: 1,
        claimable: false,
        status: 'completed',
        triggerJson: { event: 'manual.requested', eventId: key, occurredAt: began.toISOString(), metadata: {} },
        // SAFETY: nothing here reads the Run's state.
        stateJson: {} as never,
        createdAt: began,
        updatedAt: began
      })
      yield* db.insert(workUnits).values({
        id: `${key}-unit`,
        workspaceId,
        runId: key,
        kind: 'verification',
        status: 'completed',
        settledAt: now,
        ...at
      })
    })
  )

  const itself = {
    actorType: 'agent',
    actorId: agentId,
    agentId,
    runnerId,
    workspaceId,
    activeWorkspaceId: workspaceId
  } as const

  return {
    workspaceId,
    runnerId,
    ada,
    bob,
    workUnitId: `${key}-unit`,
    report: (ends: readonly ReportedEnvironmentEnd[]) =>
      inApp(
        Effect.flatMap(
          RunnerService,
          ({ reportEnvironments }) =>
            reportEnvironments?.(itself, runnerId, ends) ?? Effect.die('this service stores no Environments')
        )
      ),
    /** Without a claim, which it says one at a time. */
    reportUnclaimed: (reported: readonly ReportedUnclaimedEnvironment[]) =>
      inApp(
        Effect.flatMap(RunnerService, ({ reportUnclaimedEnvironment }) =>
          Effect.forEach(
            reported,
            one =>
              reportUnclaimedEnvironment?.(itself, runnerId, one) ?? Effect.die('this service stores no Environments'),
            { discard: true }
          )
        )
      )
  }
})

const as = (origin: string, userId: string) =>
  new KitmanEffectClient({ baseUrl: origin, headers: { authorization: `Bearer ${userId}` } })

/** What this checkout's `kitman` prints to a person signed in to the API at `origin`. */
const kitman = (origin: string, person: string, workspaceId: string, args: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-shown-' })
    yield* fs.makeDirectory(`${home}/kitman`)
    yield* fs.writeFileString(
      `${home}/kitman/auth.json`,
      encodeUnknownJsonStringSync({ sessions: { [origin]: { accessToken: person } } })
    )
    yield* fs.writeFileString(
      `${home}/kitman/config.json`,
      encodeUnknownJsonStringSync({ apiUrl: origin, activeWorkspaceId: workspaceId })
    )

    const printed = yield* runCommand(
      'bun',
      [`${import.meta.dirname}/../../cli/src/index.ts`, ...args, '--json', '--api-url', origin],
      { cwd: home, env: { HOME: home, XDG_CONFIG_HOME: home } }
    )

    return decodeJsonStringSync(printed)
  })

contract("A Runner's lost Environments on real PostgreSQL", () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

  it.live(
    'are read back with their reasons through the API and kitman runner show',
    () =>
      Effect.gen(function* () {
        const origin = yield* served
        const { runnerId, workspaceId, ada, workUnitId, report } = yield* seedRunner

        const end = { workUnitId, backend: 'vm' as const }

        yield* report([
          { ...end, environment: 'one', end: 'ended' },
          { ...end, environment: 'two', end: 'lost', loss: 'out_of_memory' }
        ])

        const losses = { engine: 0, vm_exited: 0, out_of_memory: 1, machine_restarted: 0, unknown: 0 }
        const show = ['runner', 'show', runnerId]
        const today = toDate(wallClockMillis() - 3_600_000).toISOString()

        expect(yield* as(origin, ada).getRunnerEnvironments(runnerId)).toEqual({
          runs: 1,
          environments: 2,
          lost: 1,
          losses
        })
        expect(yield* kitman(origin, ada, workspaceId, show)).toMatchObject({
          items: [
            { id: runnerId, vmRuns: 1, environments: 2, environmentsLost: 1, environmentsLostTo: 'out_of_memory: 1' }
          ]
        })

        expect(yield* as(origin, ada).getRunnerEnvironments(runnerId, { since: today })).toMatchObject({
          since: today,
          runs: 0,
          lost: 0
        })
        expect(yield* kitman(origin, ada, workspaceId, [...show, '--since', today])).toMatchObject({
          items: [{ vmSince: today, vmRuns: 0, environments: 0, environmentsLost: 0, environmentsLostTo: '' }]
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live("are not shown to another member when the Runner is a person's own", () =>
    Effect.gen(function* () {
      const origin = yield* served
      const { runnerId, bob } = yield* seedRunner

      expect((yield* Effect.flip(as(origin, bob).getRunnerEnvironments(runnerId))).status).toBe(403)
    }).pipe(Effect.scoped)
  )
})

contract('The Environments a Runner makes without a claim, on real PostgreSQL', () => {
  it.live(
    'are listed by the API and kitman runner show while wanted or running, and counted where the reader may not see',
    () =>
      Effect.gen(function* () {
        const origin = yield* served
        const { runnerId, workspaceId, ada, reportUnclaimed } = yield* seedRunner
        const [open, secret] = [`${workspaceId}-open`, `${workspaceId}-secret`]

        yield* inApp(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const now = toDate(wallClockMillis())
            const at = { createdAt: now, updatedAt: now }
            yield* db
              .insert(teams)
              .values({ id: `${secret}-team`, organizationId: workspaceId, name: secret, visibility: 'private', ...at })

            for (const repoBindingId of [open, secret])
              yield* db.insert(repoBindings).values({
                id: repoBindingId,
                workspaceId,
                ...(repoBindingId === secret ? { teamId: `${secret}-team` } : undefined),
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                name: repoBindingId,
                defaultTargetBranch: 'main',
                ...at
              })
          })
        )

        const [earlier, later] = [2, 1].map(minutes => toDate(wallClockMillis() - minutes * 60_000).toISOString())

        if (earlier === undefined || later === undefined) return yield* Effect.die('two times are made')
        const merged = { id: 'merged', kind: 'after_merge', repoBindingId: open, workUnitId: 'step-1' } as const
        const prepared = { id: 'prepared', kind: 'preparation', repoBindingId: open } as const
        const over = { id: 'over', kind: 'preparation', repoBindingId: open } as const

        yield* reportUnclaimed([
          { ...merged, state: 'wanted', at: earlier },
          { ...merged, state: 'started', environment: 'vm-1', at: earlier },
          { ...prepared, state: 'wanted', at: later },
          { ...over, state: 'wanted', at: earlier },
          { ...over, state: 'ended', at: later },
          { id: 'secret', kind: 'preparation', repoBindingId: secret, state: 'wanted', at: later }
        ])

        const repository = { repoBindingId: open, host: 'github.com', owner: 'acme', name: open }
        const { unclaimedEnvironments } = yield* as(origin, ada).getRunner(runnerId)
        expect(unclaimedEnvironments).toEqual({
          items: [
            { kind: 'after_merge', repository, state: 'running', since: earlier },
            { kind: 'preparation', repository, state: 'wanted', since: later }
          ],
          hidden: 1
        })

        const shown = yield* kitman(origin, ada, workspaceId, ['runner', 'show', runnerId])
        expect(shown).toMatchObject({
          items: [
            {
              unclaimedEnvironments: `after-merge for acme/${open} running since ${earlier}, preparation for acme/${open} wanted since ${later}, 1 in repositories you may not see`
            }
          ]
        })
        expect(encodeUnknownJsonStringSync(shown)).not.toContain(secret)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )
})
