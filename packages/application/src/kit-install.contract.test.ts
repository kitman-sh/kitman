import * as BunServices from '@effect/platform-bun/BunServices'
import { materializeKitSetup } from '@kitman/agent-runtime/kit-setup-materializer'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type KitDeployRequest } from '@kitman/core'
import { digestSha256, digestSha512 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { KitDeclarations } from '@kitman/core/kit-declarations'
import { SetupArchive } from '@kitman/core/kit-setup'
import { NpmRegistry, NpmRegistryError } from '@kitman/core/npm-registry'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { auditEvents, members, organizations, kits, kitVersions, runs, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import { KitmanDb, KitmanDbLive } from './db'
import { fakeNpmRegistry, forgetHeld, type FakeNpmRegistry, type FixtureKit } from './fake-npm-registry.test-support'
import { ControlPlaneRelease } from './kit-compatibility'
import { KitStore, KitStoreLive, type KitActor, type KitScopeRef } from './kit.store'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kit-install-${process.pid}-${wallClockMillis()}-${createId()}`.toLowerCase()

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const adminId = `${id}-admin`

const memberId = `${id}-member`

const admin: KitActor = { actorType: 'human', actorId: adminId, userId: adminId, workspaceRole: 'admin' }

const member: KitActor = { actorType: 'human', actorId: memberId, userId: memberId, workspaceRole: 'member' }

const team = { workspaceId, teamId }

const workspace = { workspaceId }

/** A Kit whose setup gives one skill, `research` unless named. */
const skillKit = (name: string, version: string, skill = 'research', extra = ''): FixtureKit => ({
  name,
  version,
  config: `import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  setup: { skills: [{ name: '${skill}', policy: 'recommended', source: { kind: 'local_path', path: 'skills/${skill}' } }] }${extra}
})
`,
  files: { [`skills/${skill}/SKILL.md`]: `${skill} as ${name} ${version} does it` }
})

const scheduled = `,
  schedules: { nightly: { name: 'Nightly', loop: 'hello', rule: { frequency: 'daily', hour: 1, minute: 0 }, timezone: 'UTC' } }`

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

contract('Kits installed from npm against Postgres and a fake registry', () => {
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
  let npm: FakeNpmRegistry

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

  /** A Team Loop for admitting Runs, deployed once. */
  const runnableLoop = `${id}-loop`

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
      Effect.map(([row]) => (row?.pins ?? []).filter(pin => pin.name.startsWith('@fixture/')))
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

  beforeAll(
    () =>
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
      ),
    60_000
  )

  afterAll(() =>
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
  )

  it.live(
    'refuses a package with no built Kit, a tampered tarball, an unserved protocol and records only a deploy may declare, recording nothing',
    () =>
      Effect.gen(function* () {
        yield* npm
          .publishFiles('@fixture/plain', '1.2.0', {
            'package.json': encodeJsonStringSync({ name: '@fixture/plain', version: '1.2.0' })
          })
          .pipe(Effect.provide(BunServices.layer))

        expect(yield* refusal(team, '@fixture/plain')).toBe(
          '@fixture/plain@1.2.0 is not a Kitman Kit: add `kitman kit build` to its prepack and publish again'
        )

        yield* publish(skillKit('@fixture/tampered', '1.0.0'))
        yield* npm.tamper('@fixture/tampered', '1.0.0')
        const tampered = yield* refusal(team, '@fixture/tampered')

        expect(tampered).toMatch(
          /^@fixture\/tampered@1\.0\.0's tarball does not match npm's integrity: expected sha512-\S+, got sha512-\S+; its publisher must publish a new version$/u
        )
        expect(tampered).toContain(`expected sha512-${digestSha512(new Uint8Array([1]), 'base64')}, got`)

        yield* publish({ ...skillKit('@fixture/old-protocol', '1.0.0'), protocolVersion: 0 })

        expect(yield* refusal(team, '@fixture/old-protocol')).toBe(
          '@fixture/old-protocol@1.0.0 was built for Runner protocol 0, which this Kitman no longer serves. Rebuild with kitman ≥ the release that builds protocol 1, and publish again'
        )

        yield* publish(skillKit('@fixture/scheduled', '1.0.0', 'research', scheduled))

        expect(yield* refusal(team, '@fixture/scheduled')).toBe(
          '@fixture/scheduled@1.0.0 declares schedules. Only the Kit you deploy may declare these: extend @fixture/scheduled from it instead'
        )

        expect(yield* installed(team)).toEqual([])
      }),
    120_000
  )

  it.live(
    'installs a Kit that defines Steps, as the official Kit does since 0.15.0',
    () =>
      Effect.gen(function* () {
        yield* publish({
          name: '@fixture/stepped',
          version: '1.0.0',
          config: `import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { defineKit, step } from '@kitman-sh/sdk/loop'

export const noted = step('noted', { payload: {}, success: Schema.Struct({}), error: Schema.Never, run: () => Effect.succeed({}) })

export default defineKit({
  setup: { skills: [{ name: 'stepped', policy: 'recommended', source: { kind: 'local_path', path: 'skills/stepped' } }] }
})
`,
          files: { 'skills/stepped/SKILL.md': 'stepped' }
        })

        yield* install(team, '@fixture/stepped')

        expect((yield* installed(team)).map(kit => kit.name)).toEqual(['@fixture/stepped'])
        yield* run(KitStore.use(store => store.remove({ ...team, name: '@fixture/stepped', actor: admin })))
      }),
    120_000
  )

  it.live(
    'installs a version the store holds again without fetching its tarball',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit('@fixture/held', '1.0.0', 'held'))
        yield* install(team, '@fixture/held')
        yield* run(KitStore.use(store => store.remove({ ...team, name: '@fixture/held', actor: admin })))

        const offline = {
          ...npm.registry,
          kit: (name: string, version: string) =>
            Effect.fail(new NpmRegistryError({ kind: 'unreachable', message: `fetched ${name}@${version}` }))
        }

        const kit = yield* run(
          KitStore.use(store => store.install({ ...workspace, name: '@fixture/held', actor: admin })).pipe(
            Effect.provideService(NpmRegistry, offline)
          )
        )

        expect([kit.name, kit.version]).toEqual(['@fixture/held', '1.0.0'])

        yield* run(KitStore.use(store => store.remove({ ...workspace, name: '@fixture/held', actor: admin })))
      }),
    120_000
  )

  it.live(
    'previews a version the store holds without fetching it, and lists no install among the deployed Kits',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit('@fixture/previewed', '1.0.0', 'previewed'))
        yield* install(team, '@fixture/previewed')

        const offline = {
          ...npm.registry,
          kit: (name: string, version: string) =>
            Effect.fail(new NpmRegistryError({ kind: 'unreachable', message: `fetched ${name}@${version}` }))
        }

        const preview = yield* run(
          KitStore.use(store => store.preview({ workspaceId, name: '@fixture/previewed', version: '1.0.0' })).pipe(
            Effect.provideService(NpmRegistry, offline)
          )
        )

        const latest = yield* run(
          KitStore.use(store => store.preview({ workspaceId, name: '@fixture/previewed' })).pipe(
            Effect.provideService(NpmRegistry, offline)
          )
        )

        const deployed = yield* run(KitStore.use(store => store.list(team)))

        expect([preview.name, preview.version]).toEqual(['@fixture/previewed', '1.0.0'])
        expect([latest.name, latest.version]).toEqual(['@fixture/previewed', '1.0.0'])
        expect(deployed.map(kit => kit.name)).not.toContain('@fixture/previewed')

        yield* run(KitStore.use(store => store.remove({ ...team, name: '@fixture/previewed', actor: admin })))

        const audited = yield* run(
          KitmanDb.use(db =>
            db
              .select({ entityType: auditEvents.entityType, action: auditEvents.action })
              .from(auditEvents)
              .where(
                and(
                  eq(auditEvents.workspaceId, team.workspaceId),
                  sql`${auditEvents.metadataJson}->>'name' = '@fixture/previewed'`
                )
              )
              .orderBy(auditEvents.createdAt, auditEvents.id)
          )
        )

        expect(audited).toEqual([
          { entityType: 'kit', action: 'kit.installed' },
          { entityType: 'kit', action: 'kit.removed' }
        ])
      }),
    120_000
  )

  it.live(
    'refuses a Kit that gives a skill another installed Kit on the Team gives, and records nothing of it',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit('@fixture/research-a', '1.0.0'))
        yield* publish(skillKit('@fixture/research-b', '1.0.0'))
        yield* install(team, '@fixture/research-a')

        expect(yield* refusal(team, '@fixture/research-b')).toBe(
          'Kits @fixture/research-a and @fixture/research-b both give this Team the skill research; remove one, or extend both, in the order you want them to win, in a Kit you deploy'
        )
        expect((yield* installed(team)).map(kit => kit.name)).toEqual(['@fixture/research-a'])

        yield* run(KitStore.use(store => store.remove({ ...team, name: '@fixture/research-a', actor: admin })))
      }),
    120_000
  )

  it.live(
    "installs on the Workspace for an admin only, records a person's own install for them alone, and pins it in the next Run",
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit('@fixture/workspace-kit', '1.0.0', 'house-style'))

        expect(yield* refusal(workspace, '@fixture/workspace-kit', member)).toBe(
          "Only a Workspace owner or admin changes the Workspace's Kits"
        )

        const kit = yield* install(workspace, '@fixture/workspace-kit')

        expect([kit.name, kit.owner, kit.version, kit.actsFor]).toEqual([
          '@fixture/workspace-kit',
          'workspace',
          '1.0.0',
          adminId
        ])

        yield* publish(skillKit('@fixture/own-kit', '1.0.0', 'notes'))
        yield* install({ workspaceId, userId: memberId }, '@fixture/own-kit', member)

        expect((yield* installed({ workspaceId, userId: memberId })).map(own => own.name)).toEqual(['@fixture/own-kit'])
        expect(yield* installed({ workspaceId, userId: adminId })).toEqual([])
        expect((yield* installed(workspace)).map(own => own.name)).toEqual(['@fixture/workspace-kit'])

        const pins = yield* pinsOf((yield* admit()).id)

        expect(pins.map(pin => [pin.name, pin.version, pin.layer])).toEqual([
          ['@fixture/workspace-kit', '1.0.0', 'workspace']
        ])

        yield* run(KitStore.use(store => store.remove({ ...workspace, name: '@fixture/workspace-kit', actor: admin })))
      }),
    120_000
  )

  it.live(
    'records the npm name, version and integrity each installed version came from',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit('@fixture/sourced', '1.0.0', 'sourced'))
        yield* install(team, '@fixture/sourced')

        const { integrity } = yield* npm.registry.kit('@fixture/sourced', '1.0.0')

        const [version] = yield* run(
          KitmanDb.use(db =>
            db
              .select({
                name: kitVersions.npmName,
                version: kitVersions.npmVersion,
                integrity: kitVersions.npmIntegrity
              })
              .from(kitVersions)
              .innerJoin(kits, eq(kits.id, kitVersions.kitId))
              .where(and(eq(kits.teamId, teamId), eq(kits.name, '@fixture/sourced')))
          )
        )

        expect(integrity).toMatch(/^sha512-/u)
        expect(version).toEqual({ name: '@fixture/sourced', version: '1.0.0', integrity })

        yield* run(KitStore.use(store => store.remove({ ...team, name: '@fixture/sourced', actor: admin })))
      }),
    120_000
  )

  it.live(
    'refuses to install a Kit whose name is deployed on the Team, naming its repository',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit('@fixture/deployed', '1.0.0', 'deployed'))
        yield* deploy(
          '@fixture/deployed',
          { loops: [], agents: {} },
          { repository: 'gitlab.com/acme/config', clean: true }
        )

        expect(yield* refusal(team, '@fixture/deployed')).toBe(
          '@fixture/deployed is deployed to this Team from gitlab.com/acme/config; change it there, or remove it before installing it from npm'
        )
      }),
    120_000
  )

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

  it.live(
    'follows npm with no Run: one lookup per Kit and channel moves every unpinned install, a pin stays, and a Run starts on the install as it stands',
    () =>
      Effect.gen(function* () {
        const version = (pins: readonly { readonly name: string; readonly version: string }[], name: string) =>
          pins.find(pin => pin.name === name)?.version

        yield* publish(skillKit('@fixture/follow', '1.0.0', 'follow'))
        yield* publish(skillKit('@fixture/pinned', '1.0.0', 'pinned'))
        yield* install(team, '@fixture/follow')
        yield* install(workspace, '@fixture/follow')
        yield* install(team, '@fixture/pinned')
        yield* run(
          KitStore.use(store => store.pin({ ...team, name: '@fixture/pinned', version: '1.0.0', actor: admin }))
        )
        yield* publish(skillKit('@fixture/follow', '1.1.0', 'follow'))
        yield* publish(skillKit('@fixture/pinned', '1.1.0', 'pinned'))

        const earlier = yield* run(
          ProgramRunStore.use(store =>
            store.admit({
              ...team,
              loop: runnableLoop,
              input: {},
              actor: { actorType: 'human', actorId: adminId },
              requestedByUserId: adminId
            })
          ).pipe(Effect.provideService(NpmRegistry, offline))
        )

        const counting = countingLatest()
        yield* follow(counting.registry)

        const later = yield* admit()

        expect(counting.asked.get('@fixture/follow stable')).toBe(1)
        expect(counting.asked.has('@fixture/pinned stable')).toBe(false)
        expect(version(yield* pinsOf(earlier.id), '@fixture/follow')).toBe('1.0.0')
        expect(version(yield* pinsOf(later.id), '@fixture/follow')).toBe('1.1.0')
        expect(version(yield* pinsOf(later.id), '@fixture/pinned')).toBe('1.0.0')
        expect((yield* installed(workspace)).find(kit => kit.name === '@fixture/follow')?.version).toBe('1.1.0')

        const unchanged = countingLatest()
        yield* follow(unchanged.registry)
        expect((yield* installed(team)).find(kit => kit.name === '@fixture/follow')?.version).toBe('1.1.0')

        yield* publish(skillKit('@fixture/follow', '1.2.0', 'follow', scheduled))
        yield* follow()

        const follow12 = (yield* installed(team)).find(kit => kit.name === '@fixture/follow')

        expect([follow12?.version, follow12?.problem]).toEqual([
          '1.1.0',
          '@fixture/follow@1.2.0 declares schedules. Only the Kit you deploy may declare these: extend @fixture/follow from it instead'
        ])
      }),
    240_000
  )

  it.live(
    'never starts a Run on a Kit whose Loop calls a host Step this Kitman does not serve, as a Kit built by a newer kitman does',
    () =>
      Effect.gen(function* () {
        const name = '@fixture/unserved-host-step'
        const loop = `${id}-unserved-reader`

        const criteriaReader = (version: string): FixtureKit => ({
          name,
          version,
          config: `import { defineKit } from '@kitman-sh/sdk/loop'
import reader from './reader'

export default defineKit({ loops: [reader] })
`,
          files: {
            'reader.ts': `import { defineLoop, taskCriteria } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: '${loop}',
  title: 'Criteria reader',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  when: [],
  run: () => Effect.as(taskCriteria('criteria'), {})
})
`
          }
        })

        /** The host Step a newer kitman lends and this Kitman has no handler for. */
        const unserved = 'hostStepFromANewerKitman'

        const callingUnserved = (declarations: KitDeclarations): KitDeclarations => ({
          ...declarations,
          loops: declarations.loops.map(({ outline = [], ...manifest }) => ({
            ...manifest,
            outline: outline.map(node =>
              node.kind === 'step' && node.step === 'taskCriteria' ? { ...node, step: unserved } : node
            )
          }))
        })

        yield* publish(criteriaReader('1.0.0'))
        yield* install(team, name)

        yield* publish({ ...criteriaReader('1.1.0'), declarations: callingUnserved })

        const published = yield* npm.registry.kit(name, '1.1.0')

        const outlined = (yield* Schema.decodeUnknownEffect(KitDeclarations)(published.declarations)).loops.flatMap(
          manifest => manifest.outline ?? []
        )

        expect(outlined.map(node => (node.kind === 'step' ? node.step : node.kind))).toContain(unserved)

        yield* follow()

        const started = yield* run(
          ProgramRunStore.use(store =>
            Effect.exit(
              store.admit({
                ...team,
                loop,
                input: {},
                actor: { actorType: 'human', actorId: adminId },
                requestedByUserId: adminId
              })
            )
          )
        )

        if (Exit.isSuccess(started)) {
          const pins = yield* pinsOf(started.value.id)
          expect(pins.find(pin => pin.name === name)?.version).toBe('1.0.0')
        } else {
          expect(String(Cause.squash(started.cause))).toContain(`${name}@1.1.0`)
        }
      }),
    240_000
  )

  it.live(
    'an older Kitman keeps a Kit on the version whose host Steps it serves, and refuses a Run of a newer one already current',
    () =>
      Effect.gen(function* () {
        const name = '@fixture/newer-host-step'
        const loop = `${id}-criteria-reader`
        const served = yield* ControlPlaneRelease

        const older = {
          version: '0.68.3',
          hostSteps: new Set([...served.hostSteps].filter(step => step !== 'taskCriteria'))
        }

        const onOlder = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, ControlPlaneRelease, older)

        const criteriaReader = (version: string, body: string): FixtureKit => ({
          name,
          version,
          config: `import { defineKit } from '@kitman-sh/sdk/loop'
import reader from './reader'

export default defineKit({ loops: [reader] })
`,
          files: {
            'reader.ts': `import { defineLoop, taskCriteria } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: '${loop}',
  title: 'Criteria reader',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  when: [],
  run: () => ${body}
})
`
          }
        })

        const admitReader = ProgramRunStore.use(store =>
          store.admit({
            ...team,
            loop,
            input: {},
            actor: { actorType: 'human', actorId: adminId },
            requestedByUserId: adminId
          })
        )

        yield* publish({
          ...criteriaReader('1.0.0', 'Effect.succeed({})'),
          kitman: '0.68.3',
          hostSteps: [...older.hostSteps]
        })
        yield* run(onOlder(KitStore.use(store => store.install({ ...team, name, actor: admin }))))

        yield* publish({ ...criteriaReader('1.1.0', "Effect.as(taskCriteria('criteria'), {})"), kitman: '0.69.0' })

        const needs = `${name}@1.1.0 needs Kitman 0.69.0 or newer: it calls host Steps this Kitman (0.68.3) does not serve (taskCriteria)`

        yield* run(onOlder(KitStore.use(store => store.followReleases([workspaceId]))))

        const held = (yield* installed(team)).find(kit => kit.name === name)
        expect([held?.version, held?.problem?.startsWith(needs)]).toEqual(['1.0.0', true])
        expect((yield* pinsOf((yield* run(onOlder(admitReader))).id)).find(pin => pin.name === name)?.version).toBe(
          '1.0.0'
        )

        expect(
          yield* run(onOlder(KitStore.use(store => Effect.flip(store.install({ workspaceId, name, actor: admin })))))
        ).toMatchObject({ code: 'kit_needs_newer_kitman', message: expect.stringContaining(needs) })

        yield* publish({ ...criteriaReader('1.2.0', "Effect.as(taskCriteria('criteria'), {})"), legacy: true })
        const legacyNeeds = `${name}@1.2.0 needs a newer Kitman: it calls host Steps this Kitman (0.68.3) does not serve (taskCriteria)`

        yield* run(onOlder(KitStore.use(store => store.followReleases([workspaceId]))))
        const stillHeld = (yield* installed(team)).find(kit => kit.name === name)
        expect([stillHeld?.version, stillHeld?.problem?.startsWith(legacyNeeds)]).toEqual(['1.0.0', true])

        const personal = { workspaceId, userId: adminId }
        yield* run(onOlder(KitStore.use(store => store.install({ ...personal, name, actor: admin }))))
        expect((yield* installed(personal)).find(kit => kit.name === name)?.version).toBe('1.2.0')

        // As after production rolls back from the Kitman that moved the install.
        yield* follow()
        expect((yield* installed(team)).find(kit => kit.name === name)?.version).toBe('1.2.0')

        const refused = yield* run(onOlder(Effect.flip(admitReader)))
        expect(refused).toMatchObject({ code: 'kit_needs_newer_kitman', message: expect.stringContaining(legacyNeeds) })
      }),
    240_000
  )

  it.live(
    'moves the other Kits while one lookup fails and another is slow, the failure showing as its install’s problem',
    () =>
      Effect.gen(function* () {
        for (const name of ['@fixture/answers', '@fixture/unanswered', '@fixture/slow']) {
          yield* publish(skillKit(name, '1.0.0', name.slice('@fixture/'.length)))
          yield* install(team, name)
          yield* publish(skillKit(name, '1.1.0', name.slice('@fixture/'.length)))
        }

        const released = yield* Deferred.make<void>()

        const flaky = {
          ...npm.registry,
          latest: (name: string, channel?: 'stable' | 'next') => {
            if (name === '@fixture/unanswered')
              return Effect.fail(
                new NpmRegistryError({ kind: 'unreachable', message: `npm did not answer for ${name}` })
              )

            const answer = npm.registry.latest(name, channel)

            return name === '@fixture/slow' ? Effect.andThen(Deferred.await(released), answer) : answer
          }
        }

        const versionOf = (name: string) => Effect.map(installed(team), kits => kits.find(kit => kit.name === name))

        const pass = yield* Effect.forkChild(follow(flaky))

        yield* versionOf('@fixture/answers').pipe(
          Effect.repeat({ until: kit => kit?.version === '1.1.0', schedule: Schedule.spaced('100 millis') }),
          Effect.timeout('60 seconds')
        )
        expect((yield* versionOf('@fixture/slow'))?.version).toBe('1.0.0')

        yield* Deferred.succeed(released, undefined)
        yield* Fiber.join(pass)

        const unanswered = yield* versionOf('@fixture/unanswered')

        expect([unanswered?.version, unanswered?.problem]).toEqual([
          '1.0.0',
          'npm did not answer for @fixture/unanswered'
        ])
        expect((yield* versionOf('@fixture/slow'))?.version).toBe('1.1.0')
      }),
    240_000
  )

  it.live(
    'fetches a release once for every install that follows it, and records a refused fetch as each one’s problem',
    () =>
      Effect.gen(function* () {
        const name = '@fixture/unfetchable'

        yield* publish(skillKit(name, '1.0.0', 'unfetchable'))
        yield* install(team, name)
        yield* install(workspace, name)
        yield* publish(skillKit(name, '1.1.0', 'unfetchable'))

        let fetches = 0

        const failing = {
          ...npm.registry,
          kit: (kit: string, version: string) =>
            kit === name
              ? Effect.andThen(
                  Effect.sync(() => (fetches += 1)),
                  Effect.fail(
                    new NpmRegistryError({ kind: 'unreachable', message: `npm did not send ${kit}@${version}` })
                  )
                )
              : npm.registry.kit(kit, version)
        }

        yield* follow(failing)

        const left = [...(yield* installed(team)), ...(yield* installed(workspace))].filter(kit => kit.name === name)

        expect(fetches).toBe(1)
        expect(left.map(kit => [kit.version, kit.problem])).toEqual([
          ['1.0.0', `npm did not send ${name}@1.1.0`],
          ['1.0.0', `npm did not send ${name}@1.1.0`]
        ])
      }),
    120_000
  )

  it.live(
    'leaves an install that moved or changed channel while npm was asked as the newer change left it',
    () =>
      Effect.gen(function* () {
        const moved = '@fixture/moved-while-asked'
        const switched = '@fixture/switched-while-asked'

        for (const name of [moved, switched]) {
          yield* publish(skillKit(name, '1.0.0', name.slice('@fixture/'.length)))
          yield* install(team, name)
          yield* publish(skillKit(name, '1.1.0', name.slice('@fixture/'.length)))
        }

        const asking = (
          asked: string,
          during: Effect.Effect<unknown>,
          answer: Effect.Effect<string, NpmRegistryError>
        ) => ({
          ...npm.registry,
          latest: (name: string, channel?: 'stable' | 'next') =>
            name === asked ? Effect.andThen(during, answer) : npm.registry.latest(name, channel)
        })

        // Another member installs 1.2.0 while the worker's lookup still answers 1.1.0.
        yield* publish(skillKit(moved, '1.2.0', moved.slice('@fixture/'.length)))
        yield* follow(
          asking(
            moved,
            run(KitStore.use(store => store.install({ ...team, name: moved, actor: member }))),
            Effect.succeed('1.1.0')
          )
        )

        const movedLeft = (yield* installed(team)).find(kit => kit.name === moved)

        expect([movedLeft?.version, movedLeft?.actsFor]).toEqual(['1.2.0', memberId])

        // The Workspace moves to next while the lookup on stable fails.
        yield* follow(
          asking(
            switched,
            channel('next'),
            Effect.fail(new NpmRegistryError({ kind: 'unreachable', message: `npm did not answer for ${switched}` }))
          )
        )
        yield* channel('stable')

        expect((yield* installed(team)).find(kit => kit.name === switched)?.problem).toBeUndefined()
      }),
    240_000
  )

  it.live(
    "follows npm's next on the Workspace's next channel, a pin over either, and never back to an older stable release",
    () =>
      Effect.gen(function* () {
        const versionOf = (name: string) =>
          Effect.map(installed(team), kits => kits.find(kit => kit.name === name)?.version)

        yield* publish(skillKit('@fixture/channel', '1.0.0', 'channel'))
        yield* publish(skillKit('@fixture/channel-pinned', '1.0.0', 'channel-pinned'))
        yield* publish(skillKit('@fixture/channel', '1.1.0-rc.1', 'channel'))
        yield* publish(skillKit('@fixture/channel-pinned', '1.1.0-rc.1', 'channel-pinned'))

        yield* install(team, '@fixture/channel')
        expect(yield* versionOf('@fixture/channel')).toBe('1.0.0')

        yield* install(team, '@fixture/channel-pinned')
        yield* run(
          KitStore.use(store => store.pin({ ...team, name: '@fixture/channel-pinned', version: '1.0.0', actor: admin }))
        )

        yield* channel('next')
        yield* install(team, '@fixture/channel')
        yield* install(team, '@fixture/channel-pinned')
        expect(yield* versionOf('@fixture/channel')).toBe('1.1.0-rc.1')
        expect(yield* versionOf('@fixture/channel-pinned')).toBe('1.0.0')

        yield* channel('stable')
        yield* install(team, '@fixture/channel')
        expect(yield* versionOf('@fixture/channel')).toBe('1.1.0-rc.1')

        yield* publish(skillKit('@fixture/channel', '1.1.0', 'channel'))
        yield* install(team, '@fixture/channel')
        expect(yield* versionOf('@fixture/channel')).toBe('1.1.0')

        yield* publish(skillKit('@fixture/channel', '1.2.0', 'channel'), 'next')
        yield* channel('next')
        yield* install(team, '@fixture/channel')
        expect(yield* versionOf('@fixture/channel')).toBe('1.2.0')

        const pinnedLatest = yield* run(
          KitStore.use(store =>
            store.pin({ ...team, name: '@fixture/channel-pinned', version: 'latest', actor: admin })
          )
        )

        expect([pinnedLatest.version, pinnedLatest.pinnedVersion]).toEqual(['1.0.0', '1.0.0'])

        yield* channel('stable')
        yield* install(team, '@fixture/channel')
        expect(yield* versionOf('@fixture/channel')).toBe('1.2.0')
      }).pipe(Effect.ensuring(stableAgain)),
    240_000
  )

  it.live(
    'keeps the release candidate an install or a carried install first landed on next after the move back to stable',
    () =>
      Effect.gen(function* () {
        const versionOf = (name: string) =>
          Effect.map(installed(team), kits => kits.find(kit => kit.name === name)?.version)

        for (const name of ['@fixture/fresh-next', '@fixture/carried-next']) {
          yield* publish(skillKit(name, '1.0.0', name.slice('@fixture/'.length)))
          yield* publish(skillKit(name, '1.1.0-rc.1', name.slice('@fixture/'.length)))
        }

        yield* channel('next')
        yield* install(team, '@fixture/fresh-next')
        expect(yield* versionOf('@fixture/fresh-next')).toBe('1.1.0-rc.1')

        yield* run(
          KitmanDb.use(db =>
            db.insert(kits).values({
              id: `${id}-carried-next`,
              workspaceId,
              teamId,
              name: '@fixture/carried-next',
              layer: 'team',
              source: 'npm'
            })
          )
        )
        yield* admit()
        expect(yield* versionOf('@fixture/carried-next')).toBeUndefined()
        yield* follow()
        expect(yield* versionOf('@fixture/carried-next')).toBe('1.1.0-rc.1')

        yield* channel('stable')
        yield* install(team, '@fixture/fresh-next')
        yield* install(team, '@fixture/carried-next')
        expect(yield* versionOf('@fixture/fresh-next')).toBe('1.1.0-rc.1')
        expect(yield* versionOf('@fixture/carried-next')).toBe('1.1.0-rc.1')
      }).pipe(Effect.ensuring(stableAgain)),
    240_000
  )

  it.live(
    "follows npm's next down on the next channel when next is retagged to an older release candidate",
    () =>
      Effect.gen(function* () {
        const versionOf = (name: string) =>
          Effect.map(installed(team), kits => kits.find(kit => kit.name === name)?.version)

        yield* publish(skillKit('@fixture/retag-next', '1.0.0', 'retag-next'))
        yield* publish(skillKit('@fixture/retag-next', '1.1.0-rc.1', 'retag-next'))
        yield* publish(skillKit('@fixture/retag-next', '1.1.0-rc.2', 'retag-next'))

        yield* channel('next')
        yield* install(team, '@fixture/retag-next')
        expect(yield* versionOf('@fixture/retag-next')).toBe('1.1.0-rc.2')

        yield* publish(skillKit('@fixture/retag-next', '1.1.0-rc.1', 'retag-next'))
        yield* install(team, '@fixture/retag-next')
        expect(yield* versionOf('@fixture/retag-next')).toBe('1.1.0-rc.1')
      }).pipe(Effect.ensuring(stableAgain)),
    240_000
  )

  it.live(
    "follows npm's latest down on a stable-only Workspace, when latest is retagged or a pin above it is lifted",
    () =>
      Effect.gen(function* () {
        const versionOf = (name: string) =>
          Effect.map(installed(team), kits => kits.find(kit => kit.name === name)?.version)

        yield* publish(skillKit('@fixture/rollback', '1.0.0', 'rollback'))
        yield* publish(skillKit('@fixture/rollback', '1.1.0', 'rollback'))
        yield* install(team, '@fixture/rollback')
        expect(yield* versionOf('@fixture/rollback')).toBe('1.1.0')

        yield* publish(skillKit('@fixture/rollback', '1.0.0', 'rollback'))
        yield* install(team, '@fixture/rollback')
        expect(yield* versionOf('@fixture/rollback')).toBe('1.0.0')

        yield* run(
          KitStore.use(store => store.pin({ ...team, name: '@fixture/rollback', version: '1.1.0', actor: admin }))
        )
        expect(yield* versionOf('@fixture/rollback')).toBe('1.1.0')

        yield* run(KitStore.use(store => store.unpin({ ...team, name: '@fixture/rollback', actor: admin })))
        expect(yield* versionOf('@fixture/rollback')).toBe('1.0.0')
      }),
    240_000
  )

  it.live.each([
    ['removed', (name: string) => KitStore.use(store => store.remove({ ...team, name, actor: admin })), []],
    [
      'pinned',
      (name: string) => KitStore.use(store => store.pin({ ...team, name, version: '1.0.0', actor: admin })),
      [['1.0.0', '1.0.0', adminId]]
    ],
    [
      'added by another member',
      (name: string) => KitStore.use(store => store.install({ ...team, name, actor: member })),
      [['1.1.0', undefined, memberId]]
    ]
  ] as const)(
    'leaves an install %s while the worker was fetching its release as it was left',
    ([outcome, during, expected]) =>
      Effect.gen(function* () {
        const name = `@fixture/raced-${outcome.replaceAll(' ', '-')}`

        yield* publish(skillKit(name, '1.0.0', name.slice('@fixture/'.length)))
        yield* install(team, name)
        yield* publish(skillKit(name, '1.1.0', name.slice('@fixture/'.length)))

        let raced = false

        const racing = {
          ...npm.registry,
          kit: (kit: string, version: string) =>
            Effect.andThen(
              kit === name && !raced
                ? Effect.andThen(
                    Effect.sync(() => (raced = true)),
                    during(name)
                  )
                : Effect.void,
              npm.registry.kit(kit, version)
            )
        }

        yield* run(
          KitStore.use(store => store.followReleases([workspaceId])).pipe(Effect.provideService(NpmRegistry, racing))
        )

        const left = (yield* installed(team)).filter(kit => kit.name === name)

        expect(raced).toBe(true)
        expect(left.map(kit => [kit.version, kit.pinnedVersion, kit.actsFor])).toEqual(expected)
      }),
    120_000
  )

  it.live(
    'installs two Kits that carry one base Kit, its Loop and Agent counting once',
    () =>
      Effect.gen(function* () {
        const base = {
          'base/package.json': encodeJsonStringSync({ name: '@fixture/shared-base', version: '1.0.0', type: 'module' }),
          'base/kitman.config.ts': `import { defineKit } from '@kitman-sh/sdk/loop'
import step from './step'

export default defineKit({ loops: [step], agents: { 'shared-agent': { instructions: 'Share.' } } })
`,
          'base/step.ts': `import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: 'shared-step',
  title: 'Shared step',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  when: [],
  run: () => Effect.succeed({})
})
`
        }

        const extending = (name: string): FixtureKit => ({
          name,
          version: '1.0.0',
          config: `import { defineKit } from '@kitman-sh/sdk/loop'
import base from './base/kitman.config.ts'

export default defineKit({ extends: [base] })
`,
          files: base
        })

        yield* publish(extending('@fixture/left-of-base'))
        yield* publish(extending('@fixture/right-of-base'))
        yield* install(team, '@fixture/left-of-base')
        yield* install(team, '@fixture/right-of-base')

        expect((yield* installed(team)).map(kit => kit.name)).toEqual(
          expect.arrayContaining(['@fixture/left-of-base', '@fixture/right-of-base'])
        )
      }),
    120_000
  )

  it.live(
    'pins a dist-tag at the exact version it names now, which a later Add keeps',
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit('@fixture/tagged', '1.0.0', 'tagged'))
        yield* install(team, '@fixture/tagged')
        yield* publish(skillKit('@fixture/tagged', '1.1.0', 'tagged'))

        const pinned = yield* run(
          KitStore.use(store => store.pin({ ...team, name: '@fixture/tagged', version: 'latest', actor: admin }))
        )

        yield* publish(skillKit('@fixture/tagged', '1.2.0', 'tagged'))
        const added = yield* install(team, '@fixture/tagged')

        expect([pinned.version, pinned.pinnedVersion]).toEqual(['1.1.0', '1.1.0'])
        expect([added.version, added.pinnedVersion]).toEqual(['1.1.0', '1.1.0'])
      }),
    120_000
  )

  it.live(
    "lets a Team's deployed Kit give a skill its installed Kit gives, the deployed Kit's coming first and winning",
    () =>
      Effect.gen(function* () {
        yield* publish(skillKit('@fixture/installed-research', '1.0.0'))
        yield* install(team, '@fixture/installed-research')

        const ownResearch = new TextEncoder().encode(
          encodeJsonStringSync({
            setup: {
              skills: [
                { name: 'research', policy: 'recommended', source: { kind: 'local_path', path: 'skills/research' } }
              ]
            },
            files: { 'skills/research/SKILL.md': { utf8: 'Research the way this Team does' } }
          })
        )

        const setup = digestSha256(ownResearch, 'hex')

        yield* run(KitStore.use(store => store.uploadBundle({ bundle: ownResearch, digest: setup })))
        yield* deploy('@fixture/team-config', {
          loops: [],
          agents: {},
          carried: [{ name: '@fixture/team-config', version: '1.0.0', setup, loops: [], agents: [] }]
        })

        const pins = (yield* pinsOf((yield* admit()).id)).filter(pin =>
          ['@fixture/team-config', '@fixture/installed-research'].includes(pin.name)
        )

        expect(pins.map(pin => pin.name)).toEqual(['@fixture/team-config', '@fixture/installed-research'])

        const archives = yield* Effect.forEach(pins, pin =>
          run(ProgramRunStore.use(store => store.bundle({ workspaceId, digest: pin.setupDigest }))).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(SetupArchive))),
            Effect.map(archive => ({ name: pin.name, version: pin.version, archive }))
          )
        )

        expect(materializeKitSetup('claude', archives).files['.claude/skills/research/SKILL.md']).toBe(
          'Research the way this Team does'
        )
      }),
    120_000
  )
  it.live(
    'moves an unpinned install whose current version declares a capability that no longer exists to the release its channel follows',
    () =>
      Effect.gen(function* () {
        const name = '@fixture/pre-rename'

        const missionReader = (version: string): FixtureKit => ({
          name,
          version,
          config: `import { defineKit } from '@kitman-sh/sdk/loop'
import reader from './reader'

export default defineKit({ loops: [reader] })
`,
          files: {
            'reader.ts': `import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: 'pre-rename-reader',
  title: 'Pre-rename reader',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: ['read_mission'],
  when: [],
  run: () => Effect.succeed({})
})
`
          }
        })

        yield* publish(missionReader('1.0.0'))
        yield* install(team, name)

        // As a version stored before the Mission rename declares it.
        yield* run(
          KitmanDb.use(db =>
            db.execute(
              sql`UPDATE kit_versions SET declarations_json = replace(declarations_json::text, 'read_mission', 'read_project')::jsonb
                WHERE kit_id IN (SELECT id FROM kits WHERE name = ${name} AND workspace_id = ${workspaceId})`
            )
          )
        )

        yield* publish(missionReader('1.1.0'))
        yield* follow()

        const moved = (yield* installed(team)).find(kit => kit.name === name)

        expect([moved?.version, moved?.problem]).toEqual(['1.1.0', undefined])
      }),
    120_000
  )
})
