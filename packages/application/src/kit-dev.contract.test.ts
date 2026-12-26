import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  teams,
  runnerReplicas,
  runners,
  runs,
  secrets,
  users
} from '@kitman/db'
import type { KitDeclarations } from '@kitman/core/kit-declarations'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import { TasksLive } from '@kitman/tasks/infrastructure'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { programLoops, resolveProgramAgent, runManifest } from './loop-catalog'
import { KitStore, KitStoreLive } from './kit.store'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { SecretKeyring, secretKeyringFrom } from './secret-keyring'
import { newTestKey } from './secret-keyring.fixture'
import { secretContext } from './secret.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kit-dev-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const authorId = `${id}-author`

const otherId = `${id}-other`

const runnerId = `${id}-runner`

const releaseSlug = `${id}-release`

const devOnlySlug = `${id}-dev-only`

const secretSlug = `${id}-secret`

const loop = (loopId: string, title: string, when: readonly unknown[] = []) => ({
  id: loopId,
  title,
  input: { type: 'object' },
  output: {},
  agents: {},
  checkout: 'none',
  when,
  offers: [],
  capabilities: []
})

const actor = (userId: string) => ({
  actorType: 'human' as const,
  actorId: userId,
  userId,
  workspaceRole: 'member'
})

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())
  const teamId = `${id}-team`

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })

  for (const userId of [authorId, otherId]) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
    yield* db.insert(members).values({ id: `${userId}-member`, organizationId: workspaceId, userId, createdAt: now })
  }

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
    scopeKind: 'personal',
    ownerUserId: authorId,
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

contract('dev versions against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      ProgramRunStoreLive.pipe(Layer.provide(database)),
      KitStoreLive.pipe(Layer.provide(database))
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | ProgramRunStore | KitStore>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const refusal = <A>(effect: Effect.Effect<A, Error, KitmanDb | ProgramRunStore | KitStore>) =>
    run(Effect.flip(effect)).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : error.message)))

  const uploaded = Effect.gen(function* () {
    const bytes = crypto.getRandomValues(new Uint8Array(64))
    const digest = digestSha256(bytes, 'hex')
    yield* KitStore.use(store => store.uploadBundle({ bundle: bytes, digest }))

    return digest
  })

  const devVersion = (userId: string, agents: KitDeclarations['agents'] = {}) =>
    Effect.gen(function* () {
      const digest = yield* uploaded

      return yield* KitStore.use(store =>
        store.createDev({
          workspaceId,
          digest,
          declarations: {
            loops: [
              loop(releaseSlug, 'Dev'),
              loop(devOnlySlug, 'Dev only', [{ event: 'tracker.issue.labelled', input: {} }]),
              { ...loop(secretSlug, 'Reads a Secret'), secrets: ['WORKSPACE_TOKEN'] }
            ],
            agents
          },
          protocolVersion: 1,
          provenance: { clean: false },
          actor: actor(userId)
        })
      )
    })

  const admit = (userId: string, devVersionId: string, loopId = releaseSlug) =>
    ProgramRunStore.use(store =>
      store.admit({
        workspaceId,
        teamId,
        loop: loopId,
        input: {},
        actor: { actorType: 'human', actorId: userId },
        requestedByUserId: userId,
        devVersionId
      })
    )

  const claim = (personalOwnerUserId?: string) =>
    run(
      ProgramRunStore.use(store =>
        store.claimOrchestration({
          workspaceId,
          teamIds: [teamId],
          runnerId,
          runnerReplicaId: `${runnerId}-replica`,
          capacitySlot: 'slot-1',
          idempotencyKey: createId(),
          ...(personalOwnerUserId === undefined ? undefined : { personalOwnerUserId })
        })
      )
    )

  const deployed = Effect.gen(function* () {
    const digest = yield* uploaded

    return yield* KitStore.use(store =>
      store.deploy({
        workspaceId,
        teamId,
        name: `@acme/${id}`,
        digest,
        declarations: { loops: [loop(releaseSlug, 'Deployed')], agents: {} },
        protocolVersion: 1,
        provenance: { clean: true },
        expectedVersion: null,
        actor: actor(authorId)
      })
    )
  })

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.live('is refused to someone with no personal Runner in the Workspace', () =>
    Effect.gen(function* () {
      expect(yield* refusal(devVersion(otherId))).toBe('personal_runner_missing')
    })
  )

  it.live("resolves for no one and leaves the deployed Kit's current version as it was", () =>
    Effect.gen(function* () {
      const current = yield* run(deployed)
      const dev = yield* run(devVersion(authorId))

      expect(dev.loops).toEqual([releaseSlug, devOnlySlug, secretSlug])

      const resolved = yield* run(KitmanDb.use(db => programLoops(db, { workspaceId, teamId })))

      expect(resolved.find(entry => entry.id === releaseSlug)).toMatchObject({
        title: 'Deployed',
        layer: 'team',
        digest: current.digest
      })
      expect(resolved.map(entry => entry.id)).not.toContain(devOnlySlug)

      const shown = yield* run(KitStore.use(store => store.show({ workspaceId, teamId, name: `@acme/${id}` })))

      expect(shown.current).toMatchObject({ number: 1, digest: current.digest, status: 'current' })
      expect(shown.versions).toHaveLength(1)
    })
  )

  it.live("admits a Run pinned to it only for its owner, and only the owner's personal Runner is offered it", () =>
    Effect.gen(function* () {
      const dev = yield* run(devVersion(authorId))

      expect(yield* refusal(admit(otherId, dev.id))).toBe('forbidden')

      const admitted = yield* run(admit(authorId, dev.id))

      const [pinned] = yield* run(
        KitmanDb.use(db =>
          db
            .select({
              kitVersionId: runs.kitVersionId,
              kitBundleDigest: runs.kitBundleDigest,
              loopLayer: runs.loopLayer
            })
            .from(runs)
            .where(eq(runs.id, admitted.id))
        )
      )

      expect(pinned).toEqual({ kitVersionId: dev.id, kitBundleDigest: dev.digest, loopLayer: 'team' })

      expect(yield* claim()).toBeUndefined()
      expect(yield* claim(otherId)).toBeUndefined()
      expect(yield* claim(authorId)).toMatchObject({ runId: admitted.id, loopDigest: dev.digest })
    })
  )

  it.live("does not let a dev Run of a Workspace member read the Workspace's Secrets", () =>
    Effect.gen(function* () {
      const now = toDate(wallClockMillis())
      const name = 'WORKSPACE_TOKEN'

      const sealed = yield* SecretKeyring.use(ring =>
        ring.seal(
          Redacted.make('token'),
          secretContext({ workspaceId, teamId: null, name, deployRepoBindingId: null, deployTarget: null })
        )
      ).pipe(Effect.provide(secretKeyringFrom(Redacted.make(newTestKey))))

      yield* run(
        KitmanDb.use(db =>
          db.insert(secrets).values({
            id: `${id}-secret`,
            workspaceId,
            name,
            ...sealed,
            setByActorType: 'human',
            setByActorId: otherId,
            setAt: now
          })
        )
      )

      const dev = yield* run(devVersion(authorId))

      expect(yield* refusal(admit(authorId, dev.id, secretSlug))).toBe('secret_missing')
    })
  )

  it.live('keeps the version a Run pins after its Kit is removed', () =>
    Effect.gen(function* () {
      const name = `@acme/${id}-removed`
      const removedSlug = `${id}-removed-loop`
      const digest = yield* run(uploaded)

      yield* run(
        KitStore.use(store =>
          store.deploy({
            workspaceId,
            teamId,
            name,
            digest,
            declarations: { loops: [loop(removedSlug, 'Removed')], agents: {} },
            protocolVersion: 1,
            provenance: { clean: true },
            expectedVersion: null,
            actor: actor(authorId)
          })
        )
      )

      const admitted = yield* run(
        ProgramRunStore.use(store =>
          store.admit({
            workspaceId,
            teamId,
            loop: removedSlug,
            input: {},
            actor: { actorType: 'human', actorId: authorId },
            requestedByUserId: authorId
          })
        )
      )

      yield* run(KitStore.use(store => store.remove({ workspaceId, teamId, name, actor: actor(authorId) })))

      const manifest = yield* run(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            const [pinned] = yield* db.select().from(runs).where(eq(runs.id, admitted.id))

            return pinned === undefined ? undefined : yield* runManifest(db, pinned)
          })
        )
      )

      expect(manifest).toMatchObject({ id: removedSlug, title: 'Removed' })
    })
  )

  it.live("resolves a dev Run's Agents from the dev version it pins", () =>
    Effect.gen(function* () {
      const dev = yield* run(devVersion(authorId, { [`${id}-writer`]: { harness: 'claude', model: 'opus' } }))

      const resolve = (pinnedVersionId?: string) =>
        run(
          KitmanDb.use(db => resolveProgramAgent(db, { workspaceId, teamId, pinnedVersionId, agent: `${id}-writer` }))
        )

      expect((yield* resolve(dev.id))?.agent).toMatchObject({ harness: 'claude', model: 'opus' })
      expect(yield* resolve()).toBeUndefined()
    })
  )
})
