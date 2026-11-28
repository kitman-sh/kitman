import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256, hmacSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { events, organizations, teams, repoBindings, runs, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { CredentialEncryptionKey, CredentialEncryptionServiceLive } from './credential-encryption.service'
import { KitmanDb, KitmanDbLive } from './db'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { ApplicationError } from './errors'
import { EventServiceLive } from './event.service'
import { MonitoringConnections, MonitoringConnectionsLive, type SignedAlert } from './monitoring-connection'
import { ProgramEventsLive } from './program-events'
import { deployedLoop } from './deployed-loop.test-support'
import { type ProgramRunStore, ProgramRunStoreLive } from './program-run.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `monitoring-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const ownerId = `${id}-owner`

const incident = { slug: `${id}-incident`, digest: digestSha256(`${id}:incident`, 'hex') }

const incidentManifest = {
  id: incident.slug,
  capabilities: ['agent_work', 'ask', 'call'],
  checkout: 'read',
  input: { type: 'object', properties: { alert: { type: 'object' } }, required: ['alert'] },
  when: [{ event: 'monitoring.alert', input: { alert: 'alert' }, values: { autoFix: true, alert: 'overridden' } }]
}

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const teamId = `${id}-team`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
  yield* db.insert(users).values({ id: ownerId, name: 'Owner', email: `${ownerId}@example.com` })
  yield* db.insert(repoBindings).values({
    id: `${id}-repo`,
    workspaceId,
    teamId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: `acme-${id}`,
    name: 'platform',
    defaultTargetBranch: 'main',
    createdAt: now,
    updatedAt: now
  })
  yield* deployedLoop({
    workspaceId,
    digest: incident.digest,
    loopSlug: incident.slug,
    manifest: incidentManifest,
    bundle: 'i',
    deployedForUserId: ownerId
  })
})

const signed = (secret: string, alert: JsonObject, sentAt = Math.floor(wallClockMillis() / 1000)) => {
  const body = new TextEncoder().encode(encodeJsonStringSync(alert))
  const timestamp = String(sentAt)

  return {
    workspaceId,
    key: 'grafana',
    body,
    timestamp,
    signature: `sha256=${hmacSha256(secret, [`${timestamp}.`, body], 'hex')}`
  }
}

contract('Monitoring Connection against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const store = ProgramRunStoreLive.pipe(Layer.provide(database))

  const eventService = EventServiceLive.pipe(
    Layer.provide(Layer.mergeAll(ProgramEventsLive.pipe(Layer.provide(database)), database))
  )

  const encryption = CredentialEncryptionServiceLive.pipe(
    Layer.provide(Layer.succeed(CredentialEncryptionKey)({ value: Redacted.make('monitoring-contract-key') }))
  )

  const monitoring = MonitoringConnectionsLive.pipe(Layer.provide(Layer.mergeAll(database, encryption, eventService)))
  const runtime = ManagedRuntime.make(Layer.mergeAll(database, store, monitoring))

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | MonitoringConnections>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const connect = run(
    Effect.flatMap(MonitoringConnections, connections => connections.connect({ workspaceId, teamId, key: 'grafana' }))
  )

  const receive = (alert: SignedAlert) =>
    run(Effect.flatMap(MonitoringConnections, connections => connections.receive(alert)))

  const refusal = (alert: SignedAlert) =>
    run(Effect.flip(Effect.flatMap(MonitoringConnections, connections => connections.receive(alert)))).pipe(
      Effect.map(error => (error instanceof ApplicationError ? error.code : error.message))
    )

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.effect(
    'records a signed alert as an Event once, and its When Clause starts the incident Loop with its values',
    () =>
      Effect.gen(function* () {
        const { secret } = yield* connect
        const alert = { title: 'Checkout error rate above 5%', service: 'checkout' }
        const delivery = signed(secret, alert)

        const admitted = yield* receive(delivery)

        expect(admitted.event).toMatchObject({
          eventType: 'monitoring.alert',
          teamId,
          source: { kind: 'webhook', provider: 'monitoring', signature: { scheme: 'hmac', verified: true } },
          payload: { data: { connection: 'grafana', alert } }
        })
        expect(admitted.starts).toEqual([{ loop: incident.slug, runId: expect.any(String) }])

        const [started] = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ input: runs.inputJson })
              .from(runs)
              .where(eq(runs.id, admitted.starts[0] && 'runId' in admitted.starts[0] ? admitted.starts[0].runId : ''))
          )
        )

        // A bound field beats a value of the same name.
        expect(started?.input).toEqual({ alert, autoFix: true })

        const again = yield* receive(delivery)

        expect(again.event.id).toBe(admitted.event.id)
        expect(again.starts).toEqual(admitted.starts)
      })
  )

  it.effect('refuses an alert that is unsigned, wrongly signed or outside the replay window', () =>
    Effect.gen(function* () {
      const { secret } = yield* connect
      const alert = { title: 'Disk full' }

      const before = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(events).where(eq(events.workspaceId, workspaceId)))
      )

      expect(yield* refusal({ ...signed(secret, alert), signature: undefined })).toBe('forbidden')
      expect(yield* refusal(signed(secret, { labels: { __name__: 'up' } }))).toBe('alert_invalid')
      expect(yield* refusal(signed('another-secret', alert))).toBe('forbidden')
      expect(yield* refusal(signed(secret, alert, Math.floor(wallClockMillis() / 1000) - 3600))).toBe('forbidden')
      expect(yield* refusal({ ...signed(secret, alert), key: 'unknown' })).toBe('not_found')

      const after = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(events).where(eq(events.workspaceId, workspaceId)))
      )

      expect(after).toHaveLength(before.length)
    })
  )

  it.effect('reconnecting replaces the secret, so alerts signed with the old one are refused', () =>
    Effect.gen(function* () {
      const old = yield* connect
      const current = yield* connect

      expect(current.connectionId).toBe(old.connectionId)
      expect(yield* refusal(signed(old.secret, { title: 'Latency' }))).toBe('forbidden')
      expect((yield* receive(signed(current.secret, { title: 'Latency' }))).event.eventType).toBe('monitoring.alert')
    })
  )
})
