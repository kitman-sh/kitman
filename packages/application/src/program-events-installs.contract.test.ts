import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { canonicalSha256, createId, type TriggerIngress } from '@kitman/core'
import { NpmRegistry } from '@kitman/core/npm-registry'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, runs, teamMembers, teams, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Scope from 'effect/Scope'
import { KitmanDb, KitmanDbLive } from './db'
import { EventService, EventServiceLive } from './event.service'
import { fakeNpmRegistry, forgetHeld, type FakeNpmRegistry } from './fake-npm-registry.test-support'
import { KitStore, KitStoreLive, type KitActor } from './kit.store'
import { ProgramEventsLive } from './program-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `program-events-installs-${process.pid}-${wallClockMillis()}-${createId()}`.toLowerCase()

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const leaverId = `${id}-ada`

const stayerId = `${id}-grace`

const kitName = '@fixture/labelled-triage'

const loopId = `${id}-labelled`

const person = (userId: string): KitActor => ({
  actorType: 'human',
  actorId: userId,
  userId,
  workspaceRole: 'member'
})

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: 'Platform', createdAt: now, updatedAt: now })

  for (const [userId, name] of [
    [leaverId, 'Ada'],
    [stayerId, 'Grace']
  ] as const) {
    yield* db.insert(users).values({ id: userId, name, email: `${userId}@example.com` })
    yield* db.insert(members).values({ id: `${userId}-member`, organizationId: workspaceId, userId, createdAt: now })
    yield* db.insert(teamMembers).values({ id: `${userId}-team-member`, teamId, userId, createdAt: now })
  }
})

const labelled = (key: string): TriggerIngress => {
  const at = toDate(wallClockMillis()).toISOString()
  const bodyDigest = canonicalSha256({ key })
  const signature = { scheme: 'hmac' as const, keyRef: 'tracker', verified: true as const, verifiedAt: at, bodyDigest }
  const data = { labels: ['agent'] }

  return {
    event: {
      contractVersion: 'run.v1',
      id: `${id}-event-${key}`,
      workspaceId,
      teamId,
      sourceKind: 'webhook',
      eventType: 'tracker.issue.labelled',
      source: {
        kind: 'webhook',
        integrationId: `${id}-tracker`,
        provider: 'linear',
        normalizedEventName: 'tracker.issue.labelled',
        bodyDigest,
        signature
      },
      auth: { mode: 'verified_signature', signature },
      correlation: {},
      occurredAt: at,
      receivedAt: at,
      ordering: { key, guarantee: 'arrival', gapPolicy: 'process_arrival' },
      payload: {
        schema: { kind: 'typebox_ref', name: 'TrackerIssue', version: '1', sha256: 'b'.repeat(64) },
        data,
        digest: canonicalSha256(data)
      },
      deduplication: { scope: 'tracker', keyDigest: canonicalSha256({ id, key }), basis: 'provider_delivery' },
      createdAt: at
    }
  }
}

contract("An installed Kit's Loops start for the person who added it, while they are in its Owner", () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const programEvents = ProgramEventsLive.pipe(Layer.provide(database))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      KitStoreLive.pipe(Layer.provide(database)),
      EventServiceLive.pipe(Layer.provide(Layer.mergeAll(programEvents, database)))
    )
  )

  const registryScope = Scope.makeUnsafe()
  let npm: FakeNpmRegistry

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | KitStore | EventService>) =>
    Effect.promise(() => runtime.runPromise(effect.pipe(Effect.provideService(NpmRegistry, npm.registry))))

  const add = (userId: string) =>
    run(KitStore.use(store => store.install({ workspaceId, teamId, name: kitName, actor: person(userId) })))

  const ingest = (key: string) =>
    run(
      Effect.flatMap(EventService, service =>
        service.ingest({
          ingress: labelled(key),
          authorization: { workspaceId, teamId, trustedSource: true, canWrite: true }
        })
      )
    )

  beforeAll(
    () =>
      runtime.runPromise(
        Effect.gen(function* () {
          npm = yield* fakeNpmRegistry.pipe(Scope.provide(registryScope), Effect.provide(BunServices.layer))
          yield* seed
          yield* forgetHeld({ name: kitName, version: '1.0.0' })

          yield* npm
            .publish({
              name: kitName,
              version: '1.0.0',
              config: `import { defineKit } from '@kitman-sh/sdk/loop'
import labelled from './loops/labelled'

export default defineKit({ loops: [labelled] })
`,
              files: {
                'loops/labelled.ts': `import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

export default defineLoop({
  id: '${loopId}',
  title: 'Labelled',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
  agents: {},
  checkout: 'none',
  capabilities: [],
  when: [{ event: 'tracker.issue.labelled', input: {} }],
  run: () => Effect.succeed({})
})
`
              }
            })
            .pipe(Effect.provide(BunServices.layer))
        })
      ),
    60_000
  )

  // Events are immutable, so the Workspace stays, as in program-events.contract.test.ts.
  afterAll(() => runtime.dispose().then(() => Effect.runPromise(Scope.close(registryScope, Exit.void))))

  it.live(
    'rejects the start while its person has left the Team, and starts for the member who adds it again',
    () =>
      Effect.gen(function* () {
        yield* add(leaverId)
        yield* run(
          KitmanDb.use(db =>
            db.delete(teamMembers).where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, leaverId)))
          )
        )

        expect((yield* ingest('after-leaving')).starts).toEqual([
          {
            loop: loopId,
            rejection: `${kitName} acts for Ada, who is no longer in Platform; Add it again to act for you`
          }
        ])

        yield* add(stayerId)
        const [start] = (yield* ingest('after-adding')).starts
        const runId = start !== undefined && 'runId' in start ? start.runId : ''

        const [admitted] = yield* run(KitmanDb.use(db => db.select().from(runs).where(eq(runs.id, runId))))

        expect(start).toEqual({ loop: loopId, runId: expect.any(String) })
        expect(admitted?.triggerJson).toMatchObject({ metadata: { requestedByUserId: stayerId } })
      }),
    60_000
  )
})
