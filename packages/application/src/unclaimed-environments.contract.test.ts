import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type ReportedUnclaimedEnvironment } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  organizations,
  repoBindings,
  runners,
  runnerUnclaimedEnvironments,
  teams
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { pruneUnclaimedEnvironments } from './retention'
import { recordUnclaimedEnvironment, unclaimedEnvironmentsOf } from './unclaimed-environments'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `unclaimed-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const otherWorkspaceId = `${id}-other-workspace`

const privateTeamId = `${id}-private-team`

const platform = `${id}-platform`

const secretRepository = `${id}-secret`

const foreign = `${id}-foreign`

const minute = 60_000

const dayMs = 86_400_000

const ago = (millis: number) => toDate(wallClockMillis() - millis).toISOString()

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const at = { createdAt: now, updatedAt: now }

  for (const organization of [workspaceId, otherWorkspaceId])
    yield* db.insert(organizations).values({ id: organization, name: organization, slug: organization, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: privateTeamId, organizationId: workspaceId, name: privateTeamId, visibility: 'private', ...at })
  yield* db.insert(agentHosts).values({ id: `${id}-host`, ...at })

  for (const [repoBindingId, owner] of [
    [platform, workspaceId],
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
      ...at
    })
})

/** A new Runner, so that each test reads its own Environments alone. */
const makeRunner = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const at = { createdAt: now, updatedAt: now }
  const runnerId = `${id}-runner-${createId()}`

  yield* db.insert(agents).values({
    id: `${runnerId}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    ...at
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
    ...at
  })

  return runnerId
})

contract('Environments no claim asked for, against Postgres', () => {
  const runtime = ManagedRuntime.make(
    KitmanDbLive.pipe(
      Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) => Effect.promise(() => runtime.runPromise(effect))

  const report = (runnerId: string, reported: ReportedUnclaimedEnvironment) =>
    run(KitmanDb.use(db => recordUnclaimedEnvironment(db, { runnerId, workspaceIds: [workspaceId], reported })))

  const listed = (runnerId: string, reader?: { readonly person: string | undefined }) =>
    run(
      KitmanDb.use(db => unclaimedEnvironmentsOf(db, { runnerId, workspaceIds: [workspaceId] })).pipe(
        Effect.provideService(TeamReader, reader)
      )
    )

  const stored = (runnerId: string) =>
    run(
      KitmanDb.use(db =>
        db.select().from(runnerUnclaimedEnvironments).where(eq(runnerUnclaimedEnvironments.runnerId, runnerId))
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

  const repository = { repoBindingId: platform, host: 'gitlab.com', owner: 'acme', name: platform }

  it.live('are listed from when they are wanted until they end, and kept with each time and the Work Unit', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)

      const environment = {
        id: createId(),
        kind: 'after_merge',
        repoBindingId: platform,
        workUnitId: 'step-1'
      } as const

      const [wantedAt, startedAt, endedAt] = [ago(3 * minute), ago(2 * minute), ago(minute)]

      yield* report(runnerId, { ...environment, state: 'wanted', at: wantedAt })
      expect(yield* listed(runnerId)).toEqual({
        items: [{ kind: 'after_merge', repository, state: 'wanted', since: wantedAt }],
        hidden: 0
      })

      yield* report(runnerId, { ...environment, state: 'started', environment: 'vm-1', at: startedAt })
      expect(yield* listed(runnerId)).toEqual({
        items: [{ kind: 'after_merge', repository, state: 'running', since: startedAt }],
        hidden: 0
      })

      yield* report(runnerId, { ...environment, state: 'ended', at: endedAt })
      expect(yield* listed(runnerId)).toEqual({ items: [], hidden: 0 })
      expect(yield* stored(runnerId)).toEqual([
        {
          runnerId,
          ...environment,
          environment: 'vm-1',
          wantedAt: toDate(wantedAt),
          startedAt: toDate(startedAt),
          endedAt: toDate(endedAt)
        }
      ])
    })
  )

  it.live('keep what was reported first when a state is sent again', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const environment = { id: createId(), kind: 'preparation', repoBindingId: platform } as const
      const first = ago(5 * minute)

      yield* report(runnerId, { ...environment, state: 'started', environment: 'vm-1', at: first })
      yield* report(runnerId, { ...environment, state: 'started', environment: 'vm-2', at: ago(minute) })

      expect(yield* stored(runnerId)).toMatchObject([
        { environment: 'vm-1', startedAt: toDate(first), workUnitId: null, wantedAt: null, endedAt: null }
      ])
    })
  )

  it.live('are only counted in a repository the reader may not see', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const since = ago(minute)
      const wanted = { kind: 'preparation', state: 'wanted', at: since } as const
      yield* report(runnerId, { ...wanted, id: createId(), repoBindingId: secretRepository })
      yield* report(runnerId, { ...wanted, id: createId(), repoBindingId: platform })

      expect(yield* listed(runnerId, { person: 'someone' })).toEqual({
        items: [{ kind: 'preparation', repository, state: 'wanted', since }],
        hidden: 1
      })
      expect((yield* listed(runnerId)).items).toHaveLength(2)
    })
  )

  it.live('are dropped in a repository the Runner does not work in, or one that is gone', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const wanted = { kind: 'preparation', state: 'wanted', at: ago(minute) } as const

      yield* report(runnerId, { ...wanted, id: createId(), repoBindingId: foreign })
      yield* report(runnerId, { ...wanted, id: createId(), repoBindingId: 'gone' })

      expect(yield* stored(runnerId)).toEqual([])
    })
  )

  it.live('take no time ahead of this clock', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)

      yield* report(runnerId, {
        id: createId(),
        kind: 'preparation',
        repoBindingId: platform,
        state: 'wanted',
        at: ago(-dayMs)
      })

      const [row] = yield* stored(runnerId)
      expect(row?.wantedAt?.getTime()).toBeLessThanOrEqual(wallClockMillis())
    })
  )

  it.live('are deleted 30 days after the last that was reported of them', () =>
    Effect.gen(function* () {
      const runnerId = yield* run(makeRunner)
      const made = { kind: 'preparation', repoBindingId: platform } as const
      const kept = createId()
      const old = createId()

      yield* report(runnerId, { ...made, id: old, state: 'wanted', at: ago(33 * dayMs) })
      yield* report(runnerId, { ...made, id: old, state: 'ended', at: ago(31 * dayMs) })
      yield* report(runnerId, { ...made, id: kept, state: 'wanted', at: ago(31 * dayMs) })
      yield* report(runnerId, { ...made, id: kept, state: 'ended', at: ago(29 * dayMs) })
      yield* run(pruneUnclaimedEnvironments({ batchSize: 1 }))

      expect((yield* stored(runnerId)).map(row => row.id)).toEqual([kept])
    })
  )
})
