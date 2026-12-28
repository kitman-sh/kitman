import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe } from '@effect/vitest'
import { createId, type KitDeployRequest } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { NpmRegistry } from '@kitman/core/npm-registry'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, runs, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Scope from 'effect/Scope'
import { KitmanDb, KitmanDbLive } from './db'
import { fakeNpmRegistry, forgetHeld, type FakeNpmRegistry, type FixtureKit } from './fake-npm-registry.test-support'
import { KitStore, KitStoreLive, type KitActor, type KitScopeRef } from './kit.store'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'

export const contract = testPostgresUrl === undefined ? describe.skip : describe

/** A Kit whose setup gives one skill, `research` unless named. */
export const skillKit = (name: string, version: string, skill = 'research', extra = ''): FixtureKit => ({
  name,
  version,
  config: `import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  setup: { skills: [{ name: '${skill}', policy: 'recommended', source: { kind: 'local_path', path: 'skills/${skill}' } }] }${extra}
})
`,
  files: { [`skills/${skill}/SKILL.md`]: `${skill} as ${name} ${version} does it` }
})

export const scheduled = `,
  schedules: { nightly: { name: 'Nightly', loop: 'hello', rule: { frequency: 'daily', hour: 1, minute: 0 }, timezone: 'UTC' } }`

/**
 * Isolated Postgres ID namespace and fake npm registry scope so split `kit-install.*.contract.test.ts` files run in
 * parallel against the same Postgres database without colliding on workspaces, users, or `npm_kit_versions`.
 */
export const createKitInstallHarness = (tag: string, fixtureScope: `@${string}`) => {
  const id = `kit-install-${tag}-${process.pid}-${wallClockMillis()}-${createId()}`.toLowerCase()
  const workspaceId = `${id}-workspace`
  const teamId = `${id}-team`
  const adminId = `${id}-admin`
  const memberId = `${id}-member`
  const admin: KitActor = { actorType: 'human', actorId: adminId, userId: adminId, workspaceRole: 'admin' }
  const member: KitActor = { actorType: 'human', actorId: memberId, userId: memberId, workspaceRole: 'member' }
  const team = { workspaceId, teamId }
  const workspace = { workspaceId }
  const runnableLoop = `${id}-loop`
  const pkg = (name: string) => `${fixtureScope}/${name}`

  const seed = Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())

    yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
    yield* db
      .insert(teams)
      .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })

    for (const [userId, role] of [
      [adminId, 'admin'],
      [memberId, 'member']
    ] as const) {
      yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
      yield* db
        .insert(members)
        .values({ id: `${userId}-member`, organizationId: workspaceId, userId, role, createdAt: now })
    }
  })

  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      ProgramRunStoreLive.pipe(Layer.provide(database)),
      KitStoreLive.pipe(Layer.provide(database))
    )
  )

  const registryScope = Scope.makeUnsafe()
  let npm!: FakeNpmRegistry

  /** Runs against the fake registry, with the clock at `at` when given. */
  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | KitStore>, at?: number) =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const real = yield* Clock.Clock
          const provided = effect.pipe(Effect.provideService(NpmRegistry, npm.registry))

          if (at === undefined) return yield* provided

          return yield* Effect.provideService(provided, Clock.Clock, {
            currentTimeMillisUnsafe: () => at,
            currentTimeMillis: Effect.succeed(at),
            currentTimeNanosUnsafe: () => BigInt(at) * 1_000_000n,
            currentTimeNanos: Effect.succeed(BigInt(at) * 1_000_000n),
            monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: real.monotonicTimeNanos,
            sleep: duration => real.sleep(duration)
          })
        })
      )
    )

  const publish = (kit: FixtureKit, tag?: 'latest' | 'next') =>
    Effect.andThen(run(forgetHeld(kit)), npm.publish(kit, tag).pipe(Effect.provide(BunServices.layer)))

  const install = (scope: KitScopeRef, name: string, actor = admin, at?: number) =>
    run(
      KitStore.use(store => store.install({ ...scope, name, actor })),
      at
    )

  const refusal = (scope: KitScopeRef, name: string, actor = admin) =>
    run(
      KitStore.use(store => Effect.flip(store.install({ ...scope, name, actor }))),
      undefined
    ).pipe(Effect.map(error => error.message))

  const installed = (scope: KitScopeRef) => run(KitStore.use(store => store.installs(scope)))

  const upload = () =>
    Effect.gen(function* () {
      const bytes = crypto.getRandomValues(new Uint8Array(64))
      const digest = digestSha256(bytes, 'hex')
      yield* run(KitStore.use(store => store.uploadBundle({ bundle: bytes, digest })))

      return digest
    })

  const deploy = (
    name: string,
    declarations: KitDeployRequest['declarations'],
    provenance: KitDeployRequest['provenance'] = { clean: true },
    expectedVersion: number | null = null
  ) =>
    Effect.gen(function* () {
      const digest = yield* upload()

      return yield* run(
        KitStore.use(store =>
          store.deploy({
            ...team,
            name,
            digest,
            declarations,
            protocolVersion: 1,
            provenance,
            expectedVersion,
            actor: admin
          })
        )
      )
    })

  const admit = (at?: number) =>
    run(
      ProgramRunStore.use(store =>
        store.admit({
          ...team,
          loop: runnableLoop,
          input: {},
          actor: { actorType: 'human', actorId: adminId },
          requestedByUserId: adminId
        })
      ),
      at
    )

  const pinsOf = (runId: string) =>
    run(KitmanDb.use(db => db.select({ pins: runs.kitPinsJson }).from(runs).where(eq(runs.id, runId)).limit(1))).pipe(
      Effect.map(([row]) => (row?.pins ?? []).filter(pin => pin.name.startsWith(`${fixtureScope}/`)))
    )

  const channel = (releaseChannel: 'stable' | 'next') =>
    run(
      KitmanDb.use(db =>
        db
          .update(organizations)
          .set({ metadata: encodeJsonStringSync({ releaseChannel }) })
          .where(eq(organizations.id, workspaceId))
      )
    )

  const stableAgain = run(
    KitmanDb.use(db => db.update(organizations).set({ metadata: null }).where(eq(organizations.id, workspaceId)))
  ).pipe(Effect.orDie)

  /** Counts each npm `latest` lookup by Kit name and channel; a Run's start makes none. */
  const countingLatest = () => {
    const asked = new Map<string, number>()

    return {
      asked,
      registry: {
        ...npm.registry,
        latest: (name: string, channel?: 'stable' | 'next') =>
          Effect.andThen(
            Effect.sync(() =>
              asked.set(`${name} ${channel ?? 'stable'}`, (asked.get(`${name} ${channel ?? 'stable'}`) ?? 0) + 1)
            ),
            npm.registry.latest(name, channel)
          )
      }
    }
  }

  const offline = {
    latest: (name: string) => Effect.die(new Error(`asked npm for ${name}`)),
    kit: (name: string, version: string) => Effect.die(new Error(`asked npm for ${name}@${version}`))
  }

  const follow = (registry: typeof npm.registry = npm.registry, at?: number) =>
    run(
      KitStore.use(store => store.followReleases([workspaceId])).pipe(Effect.provideService(NpmRegistry, registry)),
      at
    )

  const setupAll = () =>
    runtime.runPromise(
      Effect.gen(function* () {
        npm = yield* fakeNpmRegistry.pipe(Scope.provide(registryScope), Effect.provide(BunServices.layer))
        yield* seed

        const bytes = crypto.getRandomValues(new Uint8Array(64))
        const stored = digestSha256(bytes, 'hex')

        yield* KitStore.use(store => store.uploadBundle({ bundle: bytes, digest: stored }))
        yield* KitStore.use(store =>
          store.deploy({
            ...team,
            name: `${id}-loops`,
            digest: stored,
            declarations: {
              loops: [
                {
                  id: runnableLoop,
                  title: runnableLoop,
                  input: { type: 'object' },
                  output: {},
                  agents: {},
                  checkout: 'none',
                  when: [],
                  offers: [],
                  capabilities: []
                }
              ],
              agents: {}
            },
            protocolVersion: 1,
            provenance: { clean: true },
            expectedVersion: null,
            actor: admin
          })
        )
      })
    )

  const teardownAll = () =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            yield* db.delete(runs).where(eq(runs.workspaceId, workspaceId))
            yield* db.delete(organizations).where(eq(organizations.id, workspaceId))
            yield* db.delete(users).where(eq(users.id, adminId))
            yield* db.delete(users).where(eq(users.id, memberId))
          })
        )
      )
      .then(() => runtime.dispose())
      .then(() => Effect.runPromise(Scope.close(registryScope, Exit.void)))

  beforeAll(setupAll, 60_000)

  afterAll(teardownAll)

  return {
    id,
    workspaceId,
    teamId,
    adminId,
    memberId,
    admin,
    member,
    team,
    workspace,
    runnableLoop,
    pkg,
    get npm() {
      return npm
    },
    run,
    publish,
    install,
    refusal,
    installed,
    upload,
    deploy,
    admit,
    pinsOf,
    channel,
    stableAgain,
    countingLatest,
    offline,
    follow
  }
}
