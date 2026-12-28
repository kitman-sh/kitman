import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type ReportedEnvironmentEnd } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { agentHosts, agents, organizations, runners, runs, workUnits } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { environmentsOf, recordEnvironmentEnds } from './environment-ends'
import { pruneSettledWorkUnits } from './retention'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `environments-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const otherWorkspaceId = `${id}-other-workspace`

const minute = 60_000

const dayMs = 86_400_000

const noLosses = { engine: 0, vm_exited: 0, out_of_memory: 0, machine_restarted: 0, unknown: 0 }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  for (const organization of [workspaceId, otherWorkspaceId])
    yield* db.insert(organizations).values({ id: organization, name: organization, slug: organization, createdAt: now })
  yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
})

/** A new Runner, so that each test counts its own Environments alone. */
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

/** Runs that began at `began`, each with one settled Work Unit, whose ids they give in turn. */
const seedRuns = (began: readonly number[], workspace = workspaceId) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const seeded = began.map(millis => ({ runId: createId(), workUnitId: createId(), at: toDate(millis) }))

    yield* db.insert(runs).values(
      seeded.map(({ runId, at }) => ({
        id: runId,
        workspaceId: workspace,
        loopId: 'build',
        resourceVersion: 1,
        claimable: false,
        status: 'completed' as const,
        triggerJson: { event: 'manual.requested', eventId: runId, occurredAt: at.toISOString(), metadata: {} },
        // SAFETY: nothing here reads the Run's state.
        stateJson: {} as never,
        createdAt: at,
        updatedAt: at
      }))
    )
    yield* db.insert(workUnits).values(
      seeded.map(({ runId, workUnitId, at }) => ({
        id: workUnitId,
        workspaceId: workspace,
        runId,
        kind: 'verification' as const,
        status: 'completed' as const,
        settledAt: at,
        createdAt: at,
        updatedAt: at
      }))
    )

    return seeded.map(({ workUnitId }) => workUnitId)
  })

const ended = (workUnitId: string, environment: string = createId()): ReportedEnvironmentEnd => ({
  environment,
  workUnitId,
  backend: 'vm',
  end: 'ended'
})

const lost = (
  workUnitId: string,
  loss: Extract<ReportedEnvironmentEnd, { end: 'lost' }>['loss'],
  environment: string = createId()
): ReportedEnvironmentEnd => ({ environment, workUnitId, backend: 'vm', end: 'lost', loss })

contract('Lost Environments against Postgres', () => {
  const runtime = ManagedRuntime.make(
    KitmanDbLive.pipe(
      Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) => Effect.promise(() => runtime.runPromise(effect))

  const report = (runnerId: string, ends: readonly ReportedEnvironmentEnd[]) =>
    run(KitmanDb.use(db => recordEnvironmentEnds(db, { runnerId, workspaceIds: [workspaceId], ends })))

  const counted = (runnerId: string, since?: number) =>
    run(
      KitmanDb.use(db =>
        environmentsOf(db, { runnerId, ...(since === undefined ? undefined : { since: toDate(since).toISOString() }) })
      )
    )

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            yield* db.delete(runs).where(inArray(runs.workspaceId, [workspaceId, otherWorkspaceId]))
            yield* db.delete(runners).where(eq(runners.workspaceId, workspaceId))
            yield* db.delete(agents).where(eq(agents.hostId, `${id}-host`))
            yield* db.delete(agentHosts).where(eq(agentHosts.id, `${id}-host`))
            yield* db.delete(organizations).where(inArray(organizations.id, [workspaceId, otherWorkspaceId]))
          })
        )
      )
      .finally(() => runtime.dispose())
  )

  it.live('counts only the last 200 of 201 Runs that used vm, however late the oldest is reported', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const start = wallClockMillis() - dayMs
      const units = yield* run(seedRuns(Array.from({ length: 201 }, (_, index) => start + index * minute)))
      const [oldest = '', second = '', ...later] = units

      yield* report(runnerId, [...later.map(unit => ended(unit)), lost(second, 'vm_exited')])
      yield* report(runnerId, [lost(oldest, 'engine')])

      expect(yield* counted(runnerId)).toEqual({
        runs: 200,
        environments: 200,
        lost: 1,
        losses: { ...noLosses, vm_exited: 1 }
      })
    })
  )

  it.live('counts every one of 250 Runs that began after a time, and none from before or at it', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const since = wallClockMillis() - 5 * dayMs

      const before = yield* run(seedRuns([since - minute, since]))
      const after = yield* run(seedRuns(Array.from({ length: 248 }, (_, index) => since + 1 + index * minute)))
      const [first = ''] = after

      yield* report(runnerId, [
        ...before.map(unit => lost(unit, 'machine_restarted')),
        ...after.map(unit => ended(unit)),
        lost(first, 'out_of_memory')
      ])

      expect(yield* counted(runnerId, since)).toEqual({
        since: toDate(since).toISOString(),
        runs: 248,
        environments: 249,
        lost: 1,
        losses: { ...noLosses, out_of_memory: 1 }
      })
      expect(yield* counted(runnerId, since - 2 * minute)).toMatchObject({ runs: 250, lost: 3 })
    })
  )

  it.live('counts each Environment of a Work Unit that was offered again after a loss, once', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const [unit = ''] = yield* run(seedRuns([wallClockMillis()]))
      const first = lost(unit, 'out_of_memory')

      yield* report(runnerId, [first])
      yield* report(runnerId, [first, ended(unit)])

      expect(yield* counted(runnerId)).toEqual({
        runs: 1,
        environments: 2,
        lost: 1,
        losses: { ...noLosses, out_of_memory: 1 }
      })
    })
  )

  it.live('takes a loss back only for an attempt that carried on in the Environment', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const [kept = '', deleted = ''] = yield* run(seedRuns([wallClockMillis(), wallClockMillis()]))

      yield* report(runnerId, [lost(kept, 'engine', 'kept'), lost(deleted, 'engine', 'deleted')])
      yield* report(runnerId, [{ ...ended(kept, 'kept'), carriedOn: true }, ended(deleted, 'deleted')])

      expect(yield* counted(runnerId)).toMatchObject({ environments: 2, lost: 1, losses: { engine: 1 } })
    })
  )

  it.live('still counts a Run whose Work Units were deleted', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const [unit = ''] = yield* run(seedRuns([wallClockMillis() - 30 * dayMs]))
      yield* report(runnerId, [lost(unit, 'unknown')])
      yield* run(pruneSettledWorkUnits())

      expect(yield* run(KitmanDb.use(db => db.select().from(workUnits).where(eq(workUnits.id, unit))))).toEqual([])
      expect(yield* counted(runnerId)).toMatchObject({ runs: 1, lost: 1, losses: { unknown: 1 } })
    })
  )

  it.live("keeps nothing for a Work Unit outside the Runner's Workspaces, and counts no other Runner's", () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const other = yield* run(makeRunner)
      const [foreign = ''] = yield* run(seedRuns([wallClockMillis()], otherWorkspaceId))
      const [own = ''] = yield* run(seedRuns([wallClockMillis()]))

      yield* report(runnerId, [lost(foreign, 'engine'), lost('gone', 'engine')])
      yield* report(other, [lost(own, 'engine')])

      expect(yield* counted(runnerId)).toEqual({ runs: 0, environments: 0, lost: 0, losses: noLosses })
    })
  )
})
