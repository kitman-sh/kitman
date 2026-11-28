import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { canonicalSha256, createId, type TriggerIngress } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  kitVersions,
  teams,
  runnerReplicas,
  runners,
  runs,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import { TasksLive } from '@kitman/tasks/infrastructure'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { EventService, EventServiceLive } from './event.service'
import { KitStore, KitStoreLive } from './kit.store'
import { ProgramEventsLive } from './program-events'
import { ProgramRunStore, ProgramRunStoreLive, type ClaimedOrchestration } from './program-run.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kit-runs-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const deployerId = `${id}-deployer`

const runnerId = `${id}-runner`

const releaseSlug = `${id}-release`

const childSlug = `${id}-child`

type DeclaredLoop = { readonly capabilities?: readonly string[]; readonly when?: readonly WhenClause[] }

type WhenClause = { readonly event: string; readonly filter: { readonly labels: string }; readonly input: {} }

const loop = (loopId: string, overrides: DeclaredLoop = {}) => ({
  id: loopId,
  title: loopId,
  input: { type: 'object' },
  output: {},
  agents: {},
  checkout: 'none',
  when: [],
  offers: [],
  capabilities: [],
  ...overrides
})

// Provider-write capabilities, which a deployed Loop runs on shared Runners.
const declarations = {
  loops: [
    loop(releaseSlug, {
      capabilities: ['call', 'change_request'],
      when: [{ event: 'tracker.issue.labelled', filter: { labels: 'release' }, input: {} }]
    }),
    loop(childSlug)
  ],
  agents: {}
}

const deployer = { actorType: 'agent' as const, actorId: `${id}-agent`, userId: deployerId, workspaceRole: 'member' }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const teamId = `${id}-team`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
  yield* db.insert(users).values({ id: deployerId, name: 'Deployer', email: `${deployerId}@example.com` })
  yield* db
    .insert(members)
    .values({ id: `${deployerId}-member`, organizationId: workspaceId, userId: deployerId, createdAt: now })
  yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
  yield* db.insert(agents).values({
    id: `${runnerId}-agent`,
    name: 'runner',
    hostId: `${id}-host`,
    mode: 'autonomous',
    publicKey: '{}',
    metadata: encodeJsonStringSync({ workspaceId, runnerId }),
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
      secretProviderTypes: [],
      resourceLimits: {}
    },
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
  yield* db.insert(runnerReplicas).values({
    id: `${runnerId}-replica`,
    workspaceId,
    runnerId,
    name: runnerId,
    status: 'active',
    healthStatus: 'healthy',
    drainState: 'accepting',
    capacityJson: {},
    lastHeartbeatAt: now,
    createdAt: now,
    updatedAt: now
  })
})

const labelled = (key: string): TriggerIngress => {
  const data = { labels: 'release' }
  const bodyDigest = canonicalSha256({ key })
  const at = toDate(wallClockMillis()).toISOString()
  const signature = { scheme: 'hmac' as const, keyRef: 'tracker', verified: true as const, verifiedAt: at, bodyDigest }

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

contract('Runs of Loops deployed in Kits against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const events = EventServiceLive.pipe(
    Layer.provide(Layer.mergeAll(ProgramEventsLive.pipe(Layer.provide(database)), database))
  )

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      events,
      ProgramRunStoreLive.pipe(Layer.provide(database)),
      KitStoreLive.pipe(Layer.provide(database))
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | KitStore | EventService>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const deploy = (expectedVersion: number | null) =>
    run(
      Effect.gen(function* () {
        const bytes = crypto.getRandomValues(new Uint8Array(64))
        const digest = digestSha256(bytes, 'hex')
        const store = yield* KitStore
        yield* store.uploadBundle({ bundle: bytes, digest })

        yield* store.deploy({
          workspaceId,
          teamId,
          name: `@acme/${id}`,
          digest,
          declarations,
          protocolVersion: 1,
          provenance: { clean: true },
          expectedVersion,
          actor: deployer
        })

        const db = yield* KitmanDb

        const [version] = yield* db
          .select({ id: kitVersions.id })
          .from(kitVersions)
          .where(eq(kitVersions.bundleDigest, digest))

        return { id: version?.id, digest }
      })
    )

  const admit = (loopSlug: string) =>
    run(
      ProgramRunStore.use(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: loopSlug,
          input: {},
          actor: { actorType: 'human', actorId: deployerId },
          requestedByUserId: deployerId
        })
      )
    )

  const pinned = (runId: string) =>
    run(
      KitmanDb.use(db =>
        db
          .select({
            loop: runs.loopId,
            kitVersionId: runs.kitVersionId,
            kitBundleDigest: runs.kitBundleDigest,
            trigger: runs.triggerJson
          })
          .from(runs)
          .where(eq(runs.id, runId))
          .pipe(Effect.map(([row]) => row))
      )
    )

  const claim = () =>
    run(
      ProgramRunStore.use(store =>
        store.claimOrchestration({
          workspaceId,
          teamIds: [teamId],
          runnerId,
          runnerReplicaId: `${runnerId}-replica`,
          capacitySlot: 'slot-1',
          idempotencyKey: createId()
        })
      )
    )

  const leaseOf = (claimed: ClaimedOrchestration) => ({
    workUnitId: claimed.id,
    leaseOwnerId: claimed.lease.leaseOwnerId,
    runnerReplicaId: claimed.lease.runnerReplicaId,
    leaseId: claimed.lease.leaseId,
    attempt: claimed.lease.attempt,
    fencingToken: claimed.lease.fencingToken,
    capacitySlot: claimed.lease.capacitySlot
  })

  let first: { readonly id: string | undefined; readonly digest: string }

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.live('admission pins the Kit version, Loop id and bundle, and a Runner claims it', () =>
    Effect.gen(function* () {
      first = yield* deploy(null)
      const admitted = yield* admit(releaseSlug)

      expect(yield* pinned(admitted.id)).toMatchObject({
        loop: releaseSlug,
        kitVersionId: first.id,
        kitBundleDigest: first.digest
      })
      expect(admitted.loopDigest).toBe(first.digest)

      const claimed = yield* claim()

      expect(claimed).toMatchObject({ runId: admitted.id, loopDigest: first.digest, kitLoop: releaseSlug })

      if (claimed === undefined) return

      const child = yield* run(
        ProgramRunStore.use(store =>
          store.admitChild(leaseOf(claimed), { step: 'child', loop: childSlug, input: {}, deferredName: 'call/child' })
        )
      )

      expect(yield* pinned(child.runId)).toMatchObject({
        loop: childSlug,
        kitVersionId: first.id,
        kitBundleDigest: first.digest
      })
    })
  )

  it.live('a redeploy leaves an admitted Run on its version, and the next Run takes the new one', () =>
    Effect.gen(function* () {
      const before = yield* admit(releaseSlug)
      const second = yield* deploy(1)

      expect(second.digest).not.toBe(first.digest)
      expect(yield* pinned(before.id)).toMatchObject({ kitVersionId: first.id, kitBundleDigest: first.digest })
      expect(yield* pinned((yield* admit(releaseSlug)).id)).toMatchObject({
        kitVersionId: second.id,
        kitBundleDigest: second.digest
      })
    })
  )

  it.live("a deployed Loop's When Clause starts a Run for the person behind its deployer, with no Proposal", () =>
    Effect.gen(function* () {
      const ingested = yield* run(
        EventService.use(service =>
          service.ingest({
            ingress: labelled('release'),
            authorization: { workspaceId, teamId, trustedSource: true, canWrite: true }
          })
        )
      )

      const [start] = ingested.starts

      expect(ingested.starts).toEqual([{ loop: releaseSlug, runId: expect.any(String) }])

      if (start === undefined || !('runId' in start)) return

      expect(yield* pinned(start.runId)).toMatchObject({
        trigger: { event: 'tracker.issue.labelled', metadata: { requestedByUserId: deployerId } }
      })
    })
  )
})
