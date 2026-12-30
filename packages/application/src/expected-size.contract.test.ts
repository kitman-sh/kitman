import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type ReportedSize, type SizedWork } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { agentHosts, agents, organizations, repoBindings, runners, teams } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { expectedSize, recordSizes, sizesOf, type WorkToSize } from './expected-size'
import { pruneRunnerSizes } from './retention'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `sizes-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const otherWorkspaceId = `${id}-other-workspace`

const privateTeamId = `${id}-private-team`

const platform = `${id}-platform`

const website = `${id}-website`

const secretRepository = `${id}-secret`

const foreign = `${id}-foreign`

const dayMs = 86_400_000

const minute = 60_000

const checkDefault = { memoryMib: 6 * 1024, cores: 3, durationMillis: 30 * minute }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  for (const organization of [workspaceId, otherWorkspaceId])
    yield* db.insert(organizations).values({ id: organization, name: organization, slug: organization, createdAt: now })
  yield* db.insert(teams).values({
    id: privateTeamId,
    organizationId: workspaceId,
    name: privateTeamId,
    visibility: 'private',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })

  for (const [repoBindingId, owner] of [
    [platform, workspaceId],
    [website, workspaceId],
    [secretRepository, workspaceId],
    [foreign, otherWorkspaceId]
  ] as const)
    yield* db.insert(repoBindings).values({
      id: repoBindingId,
      workspaceId: owner,
      ...(repoBindingId === secretRepository ? { teamId: privateTeamId } : undefined),
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      name: repoBindingId,
      defaultTargetBranch: 'main',
      createdAt: now,
      updatedAt: now
    })
})

/** A new Runner, so that each test learns from its own sizes alone. */
const makeRunner = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const runnerId = `${id}-runner-${createId()}`

  yield* db.insert(agents).values({
    id: `${runnerId}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runners).values({
    id: runnerId,
    workspaceId,
    agentIdentityId: `${runnerId}-agent`,
    scopeKind: 'workspace',
    teamAccessMode: 'all',
    name: runnerId,
    status: 'active',
    capabilitiesJson: {
      harnesses: [],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: []
    },
    createdAt: now,
    updatedAt: now
  })

  return runnerId
})

const check = (name: string): SizedWork => ({ kind: 'check', check: name })

/** A size of the `test` check of the platform repository that ended just now, using two cores for a minute. */
const size = (fields: Partial<ReportedSize> = {}): ReportedSize => ({
  id: createId(),
  environment: 'environment-1',
  repoBindingId: platform,
  workUnitId: 'unit-1',
  work: check('test'),
  peakMemoryMib: 1000,
  cpuMillis: 2 * minute,
  durationMillis: minute,
  partial: false,
  endedAt: toDate(wallClockMillis()).toISOString(),
  ...fields
})

const ago = (millis: number) => toDate(wallClockMillis() - millis).toISOString()

contract('Expected sizes against Postgres', () => {
  const runtime = ManagedRuntime.make(
    KitmanDbLive.pipe(
      Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) => Effect.promise(() => runtime.runPromise(effect))

  const report = (runnerId: string, sizes: readonly ReportedSize[]) =>
    run(KitmanDb.use(db => recordSizes(db, { runnerId, workspaceIds: [workspaceId], sizes })))

  const expected = (runnerId: string, work: WorkToSize['work'], repoBindingId: string | undefined = platform) =>
    run(KitmanDb.use(db => expectedSize(db, { runnerId, repoBindingId, work })))

  const listed = (runnerId: string, reader?: { readonly person: string | undefined }) =>
    run(
      KitmanDb.use(db => sizesOf(db, { runnerId, workspaceIds: [workspaceId] })).pipe(
        Effect.provideService(TeamReader, reader)
      )
    )

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            yield* db.delete(runners).where(eq(runners.workspaceId, workspaceId))
            yield* db.delete(agents).where(eq(agents.hostId, `${id}-host`))
            yield* db.delete(agentHosts).where(eq(agentHosts.id, `${id}-host`))
            yield* db.delete(repoBindings).where(inArray(repoBindings.workspaceId, [workspaceId, otherWorkspaceId]))
            yield* db.delete(organizations).where(inArray(organizations.id, [workspaceId, otherWorkspaceId]))
          })
        )
      )
      .finally(() => runtime.dispose())
  )

  it.live('expects the 90th percentile of the last 20 of 21 sizes of a check', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)

      // The oldest is the largest, so counting it would raise every percentile.
      const oldest = size({
        peakMemoryMib: 9000,
        cpuMillis: 90 * minute,
        durationMillis: 10 * minute,
        endedAt: ago(30 * minute)
      })

      const last = Array.from({ length: 20 }, (_, index) =>
        size({
          peakMemoryMib: (index + 1) * 100,
          cpuMillis: (index + 1) * (index + 1) * 1000,
          durationMillis: (index + 1) * 1000,
          endedAt: ago((20 - index) * minute)
        })
      )

      yield* report(runnerId, [oldest, ...last])

      expect(yield* expected(runnerId, check('test'))).toEqual({ memoryMib: 1800, cores: 18, durationMillis: 18_000 })
    })
  )

  it.live('learns each check of a repository, and the same check of two repositories, on its own', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const three = (fields: Partial<ReportedSize>) => Array.from({ length: 3 }, () => size(fields))

      yield* report(runnerId, [
        ...three({ peakMemoryMib: 4000 }),
        ...three({ peakMemoryMib: 300, work: check('lint') }),
        ...three({ peakMemoryMib: 700, repoBindingId: website })
      ])

      expect(yield* expected(runnerId, check('test'))).toEqual({ memoryMib: 4000, cores: 2, durationMillis: minute })
      expect((yield* expected(runnerId, check('lint'))).memoryMib).toBe(300)
      expect((yield* expected(runnerId, check('test'), website)).memoryMib).toBe(700)
    })
  )

  it.live('expects at least twice the memory a check ran out of, until 20 further sizes of it', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)

      const smaller = (minutesAgo: readonly number[]) =>
        report(
          runnerId,
          minutesAgo.map(at => size({ peakMemoryMib: 1500, endedAt: ago(at * minute) }))
        )

      yield* smaller([70, 69, 68])
      // Its VM ended for memory, so some of what it used is missing.
      yield* report(runnerId, [
        size({ peakMemoryMib: 1900, outOfMemoryMib: 8192, partial: true, endedAt: ago(60 * minute) })
      ])
      expect((yield* expected(runnerId, check('test'))).memoryMib).toBe(16_384)

      yield* smaller([50, 49, 48, 47, 46])
      expect((yield* expected(runnerId, check('test'))).memoryMib).toBe(16_384)
      expect((yield* expected(runnerId, { kind: 'verification' })).memoryMib).toBe(16_384)
      expect((yield* expected(runnerId, check('lint'))).memoryMib).toBe(checkDefault.memoryMib)

      yield* smaller(Array.from({ length: 14 }, (_, index) => 40 - index))
      expect((yield* expected(runnerId, check('test'))).memoryMib).toBe(16_384)

      yield* smaller([1])
      expect((yield* expected(runnerId, check('test'))).memoryMib).toBe(1500)
    })
  )

  it.live('learns nothing from another Runner', () =>
    Effect.gen(function* () {
      const [busy, fresh] = [yield* run(makeRunner), yield* run(makeRunner)]
      yield* report(busy, [size(), size(), size()])

      expect(yield* expected(fresh, check('test'))).toEqual(checkDefault)
    })
  )

  it.live('expects the default of its kind for work without a size', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)

      expect(yield* expected(runnerId, { kind: 'agent' })).toEqual({
        memoryMib: 8 * 1024,
        cores: 1,
        durationMillis: 60 * minute
      })
      expect(yield* expected(runnerId, check('test'))).toEqual(checkDefault)

      for (const kind of ['setup', 'measure', 'command', 'after_merge', 'preparation'] as const)
        expect(yield* expected(runnerId, { kind })).toEqual(checkDefault)
    })
  )

  it.live('expects of each value the larger of the default and what was seen, until it has three sizes', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const large = { peakMemoryMib: 7000, cpuMillis: minute, durationMillis: minute }
      const long = { peakMemoryMib: 500, cpuMillis: 45 * minute, durationMillis: 45 * minute }
      yield* report(runnerId, [size(large), size(long)])

      expect(yield* expected(runnerId, check('test'))).toEqual({
        memoryMib: 7000,
        cores: 3,
        durationMillis: 45 * minute
      })

      yield* report(runnerId, [size(long)])

      expect(yield* expected(runnerId, check('test'))).toEqual({
        memoryMib: 7000,
        cores: 1,
        durationMillis: 45 * minute
      })
    })
  )

  it.live('always expects a Loop program to need 1 GiB and a quarter of a core', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const program = { kind: 'program' } as const
      expect(yield* expected(runnerId, program)).toMatchObject({ memoryMib: 1024, cores: 0.25 })

      yield* report(
        runnerId,
        Array.from({ length: 3 }, () => size({ work: program, peakMemoryMib: 3000 }))
      )

      expect(yield* expected(runnerId, program)).toEqual({ memoryMib: 1024, cores: 0.25, durationMillis: minute })
    })
  )

  it.live(
    'expects a Verification to need the most of its setup and any one check, and the sum of their durations',
    () =>
      Effect.gen(function* () {
        const runnerId = yield* run(makeRunner)
        const three = (fields: Partial<ReportedSize>) => Array.from({ length: 3 }, () => size(fields))

        yield* report(runnerId, [
          ...three({ work: { kind: 'setup' }, peakMemoryMib: 900, cpuMillis: minute }),
          ...three({ peakMemoryMib: 5000, durationMillis: 5 * minute, cpuMillis: 5 * minute }),
          ...three({ work: check('lint'), peakMemoryMib: 1200, durationMillis: 2 * minute, cpuMillis: 8 * minute }),
          ...three({ work: check('old'), peakMemoryMib: 9000, cpuMillis: 9 * minute, endedAt: ago(31 * dayMs) }),
          ...three({ work: check('test'), peakMemoryMib: 9999, repoBindingId: website })
        ])

        expect(yield* expected(runnerId, { kind: 'verification', checks: ['lint', 'test'] })).toEqual({
          memoryMib: 5000,
          cores: 4,
          durationMillis: 8 * minute
        })
        expect(yield* expected(runnerId, { kind: 'verification', checks: ['lint'] })).toEqual({
          memoryMib: 1200,
          cores: 4,
          durationMillis: 3 * minute
        })
        // Its checks are not known: every check of the last 30 days counts, and `old` does not.
        expect(yield* expected(runnerId, { kind: 'verification' })).toEqual({
          memoryMib: 5000,
          cores: 4,
          durationMillis: 8 * minute
        })
      })
  )

  it.live.each(['measure', 'command'] as const)(
    'expects a %s to need twice the memory its setup ran out of, and nothing else of its setup',
    kind =>
      Effect.gen(function* () {
        const runnerId = yield* run(makeRunner)
        const setup = { work: { kind: 'setup' }, peakMemoryMib: 5000 } as const
        yield* report(runnerId, [
          ...Array.from({ length: 3 }, () => size({ work: { kind } })),
          ...Array.from({ length: 3 }, () => size(setup))
        ])

        expect(yield* expected(runnerId, { kind })).toMatchObject({ memoryMib: 1000, durationMillis: minute })

        yield* report(runnerId, [size({ ...setup, partial: true, outOfMemoryMib: 6000 })])

        expect(yield* expected(runnerId, { kind })).toMatchObject({ memoryMib: 12_000, durationMillis: minute })
        expect((yield* listed(runnerId)).items.find(({ work }) => work.kind === kind)?.expected.memoryMib).toBe(12_000)
      })
  )

  it.live('expects setup and one check of a Verification whose checks are not known and none was recorded', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)

      expect(yield* expected(runnerId, { kind: 'verification' })).toEqual({
        ...checkDefault,
        durationMillis: 60 * minute
      })
    })
  )

  it.live('does not count a check with only a partial size in the last 30 days towards a Verification', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const three = (fields: Partial<ReportedSize>) => Array.from({ length: 3 }, () => size(fields))

      yield* report(runnerId, [
        ...three({ work: { kind: 'setup' } }),
        ...three({}),
        ...three({ work: check('old'), peakMemoryMib: 9000, endedAt: ago(31 * dayMs) }),
        size({ work: check('old'), partial: true }),
        size({ work: check('lost'), partial: true })
      ])

      expect(yield* expected(runnerId, { kind: 'verification' })).toEqual({
        memoryMib: 1000,
        cores: 2,
        durationMillis: 2 * minute
      })
    })
  )

  it.live('expects nothing of setup in a Verification whose repository has none', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      yield* report(runnerId, [size(), size(), size()])

      expect(yield* expected(runnerId, { kind: 'verification', setup: false })).toEqual({
        memoryMib: 1000,
        cores: 2,
        durationMillis: minute
      })
      expect(yield* expected(runnerId, { kind: 'verification', setup: false, checks: [] })).toEqual({
        memoryMib: 0,
        cores: 0,
        durationMillis: 0
      })
    })
  )

  it.live('stores a size that ended in a leap second', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      yield* report(runnerId, [size({ endedAt: '2016-12-31T23:59:60Z' })])

      expect(yield* listed(runnerId)).toMatchObject({ items: [{ sizes: 1 }] })
    })
  )

  it.live('stores a size reported twice once, and does not count a partial one', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const once = size()
      yield* report(runnerId, [once, once])
      yield* report(runnerId, [once, size({ partial: true, peakMemoryMib: 20_000 })])

      expect(yield* listed(runnerId)).toMatchObject({ items: [{ sizes: 1, highest: { memoryMib: 1000 } }] })
      expect(yield* expected(runnerId, check('test'))).toEqual(checkDefault)
    })
  )

  it.live('keeps the sizes of two Runners that gave them the same id', () =>
    Effect.gen(function* () {
      const [one, other] = [yield* run(makeRunner), yield* run(makeRunner)]
      const same = size()
      yield* report(one, [same])
      yield* report(other, [same])

      expect((yield* listed(one)).items).toHaveLength(1)
      expect((yield* listed(other)).items).toHaveLength(1)
    })
  )

  it.live('counts an agent Step and its after-merge under one Work Unit each for its own kind', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      yield* report(runnerId, [
        size({ work: { kind: 'agent' }, peakMemoryMib: 9000 }),
        size({ work: { kind: 'after_merge' }, peakMemoryMib: 7000, environment: 'environment-2' })
      ])

      expect(yield* listed(runnerId)).toMatchObject({
        items: [
          { work: { kind: 'after_merge' }, sizes: 1, highest: { memoryMib: 7000 } },
          { work: { kind: 'agent' }, sizes: 1, highest: { memoryMib: 9000 } }
        ]
      })
      expect((yield* expected(runnerId, { kind: 'agent' })).memoryMib).toBe(9000)
      expect((yield* expected(runnerId, { kind: 'after_merge' })).memoryMib).toBe(7000)
    })
  )

  it.live('stores the sizes of two Environments one lease used after a loss', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const step = { work: { kind: 'agent' }, workUnitId: 'unit-1' } as const
      yield* report(runnerId, [size({ ...step, environment: 'lost' }), size({ ...step, environment: 'fresh' })])

      expect(yield* listed(runnerId)).toMatchObject({ items: [{ work: { kind: 'agent' }, sizes: 2 }] })
    })
  )

  it.live(
    'lists each key with its sizes, what is expected and the highest seen, without what the reader may not read',
    () =>
      Effect.gen(function* () {
        const runnerId = yield* run(makeRunner)
        yield* report(runnerId, [
          ...Array.from({ length: 21 }, (_, index) =>
            size({ peakMemoryMib: index === 0 ? 8000 : 1000, endedAt: ago((21 - index) * minute) })
          ),
          size({ repoBindingId: secretRepository })
        ])

        const shown = {
          repository: { repoBindingId: platform, host: 'gitlab.com', owner: 'acme', name: platform },
          work: check('test'),
          sizes: 21,
          expected: { memoryMib: 1000, cores: 2, durationMillis: minute },
          highest: { memoryMib: 8000, cores: 2, durationMillis: minute }
        }

        expect(yield* listed(runnerId, { person: 'someone' })).toEqual({ items: [shown] })
        expect((yield* listed(runnerId)).items.map(item => item.repository?.repoBindingId)).toEqual([
          platform,
          secretRepository
        ])
      })
  )

  it.live('takes sizes without a repository, and drops those of one the Runner does not serve', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const { repoBindingId: _, ...withoutRepository } = size({ work: { kind: 'agent' }, peakMemoryMib: 9000 })
      yield* report(runnerId, [size({ repoBindingId: foreign }), size({ repoBindingId: 'gone' }), withoutRepository])

      const { items } = yield* listed(runnerId)
      expect(items).toHaveLength(1)
      expect(items[0]?.repository).toBeUndefined()
      expect(
        (yield* run(
          KitmanDb.use(db => expectedSize(db, { runnerId, repoBindingId: undefined, work: { kind: 'agent' } }))
        )).memoryMib
      ).toBe(9000)
    })
  )

  it.live('does not let a size from a clock that runs ahead count as the latest for good', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      yield* report(runnerId, [size({ peakMemoryMib: 9000, endedAt: '2999-01-01T00:00:00.000Z' })])
      yield* report(
        runnerId,
        Array.from({ length: 20 }, () => size({ endedAt: toDate(wallClockMillis() + 1).toISOString() }))
      )

      expect((yield* expected(runnerId, check('test'))).memoryMib).toBe(1000)
    })
  )

  it.live('keeps sizes for 90 days', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      yield* report(runnerId, [size({ endedAt: ago(91 * dayMs) }), size({ endedAt: ago(89 * dayMs) })])
      yield* run(pruneRunnerSizes({ batchSize: 1 }))

      expect(yield* listed(runnerId)).toMatchObject({ items: [{ sizes: 1 }] })
    })
  )
})
