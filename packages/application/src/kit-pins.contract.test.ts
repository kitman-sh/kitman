import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, type KitDeployRequest } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  kitBundles,
  runnerReplicas,
  runners,
  runs,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { agentListings, loopListings, resolveProgramAgent, resolveProgramLoop } from './loop-catalog'
import { KitStore, KitStoreLive } from './kit.store'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kit-pins-${process.pid}-${wallClockMillis()}-${createId()}`.toLowerCase()

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const authorId = `${id}-author`

const runnerId = `${id}-runner`

const loop = (loopId: string) => ({
  id: loopId,
  title: loopId,
  input: { type: 'object' },
  output: {},
  agents: {},
  checkout: 'none',
  when: [],
  offers: [],
  capabilities: []
})

const author = { actorType: 'human' as const, actorId: authorId, userId: authorId, workspaceRole: 'admin' }

const randomBytes = () => crypto.getRandomValues(new Uint8Array(64))

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })
  yield* db.insert(users).values({ id: authorId, name: authorId, email: `${authorId}@example.com` })
  yield* db
    .insert(members)
    .values({ id: `${authorId}-member`, organizationId: workspaceId, userId: authorId, role: 'admin', createdAt: now })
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

contract('Kit pins on admitted Runs against Postgres', () => {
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

  const upload = () =>
    Effect.gen(function* () {
      const bytes = randomBytes()
      const digest = digestSha256(bytes, 'hex')
      yield* run(KitStore.use(store => store.uploadBundle({ bundle: bytes, digest })))

      return digest
    })

  /** A Kit's carried entry with a freshly uploaded setup archive. */
  const carried = (name: string, version: string, loops: readonly string[] = [], agents: readonly string[] = []) =>
    Effect.map(upload(), setup => ({ name, version, setup, loops, agents }))

  const deploy = (
    name: string,
    declarations: KitDeployRequest['declarations'],
    scope: { readonly teamId?: string } = {},
    expectedVersion: number | null = null
  ) =>
    Effect.gen(function* () {
      const digest = yield* upload()

      return yield* run(
        KitStore.use(store =>
          store.deploy({
            workspaceId,
            ...scope,
            name,
            digest,
            declarations,
            protocolVersion: 1,
            provenance: { clean: true },
            expectedVersion,
            actor: author
          })
        )
      )
    })

  const admit = (loopId: string, devVersionId?: string) =>
    run(
      ProgramRunStore.use(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: loopId,
          input: {},
          actor: { actorType: 'human', actorId: authorId },
          requestedByUserId: authorId,
          ...(devVersionId === undefined ? undefined : { devVersionId })
        })
      )
    )

  /** The admitted Run's pins of this test's Kits. */
  const pinsOf = (runId: string) =>
    run(KitmanDb.use(db => db.select({ pins: runs.kitPinsJson }).from(runs).where(eq(runs.id, runId)).limit(1))).pipe(
      Effect.map(([row]) => (row?.pins ?? []).filter(pin => pin.name.startsWith(id)))
    )

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() =>
    runtime
      .runPromise(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            yield* db.delete(runs).where(eq(runs.workspaceId, workspaceId))
            yield* db.delete(organizations).where(eq(organizations.id, workspaceId))
          })
        )
      )
      .then(() => runtime.dispose())
  )

  it.live('pins the Team and Workspace Kits nearest first, and a later deploy leaves an admitted Run pinned', () =>
    Effect.gen(function* () {
      const workspaceKit = yield* carried(`${id}-workspace-kit`, '2.0.0')
      yield* deploy(workspaceKit.name, { loops: [], agents: {}, carried: [workspaceKit] })

      const teamLoop = `${id}-team-loop`
      const teamKit = yield* carried(`${id}-team-kit`, '1.0.0', [teamLoop])
      const teamDeclarations = { loops: [loop(teamLoop)], agents: {}, carried: [teamKit] }
      yield* deploy(teamKit.name, teamDeclarations, { teamId })

      const admitted = yield* admit(teamLoop)

      const pinned = [
        { name: teamKit.name, version: '1.0.0', setupDigest: teamKit.setup, layer: 'team' },
        { name: workspaceKit.name, version: '2.0.0', setupDigest: workspaceKit.setup, layer: 'workspace' }
      ]

      expect(yield* pinsOf(admitted.id)).toEqual(pinned)

      const redeployed = yield* carried(teamKit.name, '1.1.0', [teamLoop])
      yield* deploy(teamKit.name, { ...teamDeclarations, carried: [redeployed] }, { teamId }, 1)

      expect(yield* pinsOf(admitted.id)).toEqual(pinned)

      const served = (digest: string) => run(ProgramRunStore.use(store => store.bundle({ workspaceId, digest })))

      expect(yield* served(teamKit.setup)).toBeDefined()
      expect(yield* served(redeployed.setup)).toBeUndefined()
    })
  )

  it.live('keeps a setup archive a Run pins after its Kit is removed and the archive ages', () =>
    Effect.gen(function* () {
      const loopId = `${id}-removed-loop`
      yield* deploy(`${id}-removed-runs`, { loops: [loop(loopId)], agents: {} }, { teamId })
      const kit = yield* carried(`${id}-removed-kit`, '1.0.0')
      yield* deploy(kit.name, { loops: [], agents: {}, carried: [kit] }, { teamId })
      yield* admit(loopId)

      yield* run(KitStore.use(store => store.remove({ workspaceId, teamId, name: kit.name, actor: author })))
      yield* run(
        KitmanDb.use(db =>
          db
            .update(kitBundles)
            .set({ referencedAt: toDate(wallClockMillis() - 8 * 24 * 60 * 60 * 1000) })
            .where(eq(kitBundles.digest, kit.setup))
        )
      )
      yield* run(KitStore.use(store => store.pruneBundles))

      expect(yield* run(ProgramRunStore.use(store => store.bundle({ workspaceId, digest: kit.setup })))).toBeDefined()
    })
  )

  it.live('pins a Kit two Team Kits carry once, at its first position and highest version', () =>
    Effect.gen(function* () {
      const sharedName = `${id}-shared`
      const loopId = `${id}-shared-loop`
      const sharedOld = yield* carried(sharedName, '1.0.0')
      const sharedNew = yield* carried(sharedName, '1.1.0')
      const first = yield* carried(`${id}-shared-a`, '1.0.0', [loopId])
      const second = yield* carried(`${id}-shared-b`, '1.0.0')

      yield* deploy(first.name, { loops: [loop(loopId)], agents: {}, carried: [first, sharedOld] }, { teamId })
      yield* deploy(second.name, { loops: [], agents: {}, carried: [second, sharedNew] }, { teamId })

      const pins = (yield* pinsOf((yield* admit(loopId)).id)).filter(pin =>
        [first.name, second.name, sharedName].includes(pin.name)
      )

      expect(pins.map(pin => [pin.name, pin.version, pin.setupDigest])).toEqual([
        [first.name, '1.0.0', first.setup],
        [sharedName, '1.1.0', sharedNew.setup],
        [second.name, '1.0.0', second.setup]
      ])
    })
  )

  it.live('deploys two Kits that carry one base Kit, its Loop counting once', () =>
    Effect.gen(function* () {
      const loopId = `${id}-based-loop`
      const shared = yield* carried(`${id}-base`, '1.0.0', [loopId])
      const left = yield* carried(`${id}-based-left`, '1.0.0')
      const right = yield* carried(`${id}-based-right`, '1.0.0')

      yield* deploy(left.name, { loops: [loop(loopId)], agents: {}, carried: [left, shared] }, { teamId })
      yield* deploy(right.name, { loops: [loop(loopId)], agents: {}, carried: [right, shared] }, { teamId })

      const pins = (yield* pinsOf((yield* admit(loopId)).id)).map(pin => pin.name)

      expect(pins.filter(name => name === shared.name)).toEqual([shared.name])
    })
  )

  it.live("resolves a shared Kit's Loop and Agent from the copy whose version its setup pins", () =>
    Effect.gen(function* () {
      const loopId = `${id}-versioned-loop`
      const agentId = `${id}-versioned-agent`
      const older = yield* carried(`${id}-versioned`, '1.0.0', [loopId], [agentId])
      const newer = yield* carried(`${id}-versioned`, '1.1.0', [loopId], [agentId])
      const left = yield* carried(`${id}-a-left`, '1.0.0')
      const right = yield* carried(`${id}-z-right`, '1.0.0')

      yield* deploy(
        left.name,
        {
          loops: [{ ...loop(loopId), title: 'older' }],
          agents: { [agentId]: { instructions: 'Older.' } },
          carried: [left, older]
        },
        { teamId }
      )
      yield* deploy(
        right.name,
        {
          loops: [{ ...loop(loopId), title: 'newer' }],
          agents: { [agentId]: { instructions: 'Newer.' } },
          carried: [right, newer]
        },
        { teamId }
      )

      const scope = { workspaceId, teamId }
      const resolved = yield* run(KitmanDb.use(db => resolveProgramLoop(db, { ...scope, loop: loopId })))
      const agent = yield* run(KitmanDb.use(db => resolveProgramAgent(db, { ...scope, agent: agentId })))
      const pins = yield* pinsOf((yield* admit(loopId)).id)

      expect(resolved?.entry.kit).toBe(right.name)
      expect(agent?.agent.instructions).toBe('Newer.')
      expect(pins.find(pin => pin.name === newer.name)?.version).toBe('1.1.0')
    })
  )

  it.live("drops a Loop and an Agent a shared Kit's newer version removed", () =>
    Effect.gen(function* () {
      const keptId = `${id}-trimmed-kept`
      const loopId = `${id}-trimmed-loop`
      const agentId = `${id}-trimmed-agent`
      const older = yield* carried(`${id}-trimmed`, '1.0.0', [keptId, loopId], [agentId])
      const newer = yield* carried(`${id}-trimmed`, '1.1.0', [keptId])
      const left = yield* carried(`${id}-trimmed-a-left`, '1.0.0')
      const right = yield* carried(`${id}-trimmed-z-right`, '1.0.0')

      yield* deploy(
        left.name,
        {
          loops: [loop(keptId), loop(loopId)],
          agents: { [agentId]: { instructions: 'Removed.' } },
          carried: [left, older]
        },
        { teamId }
      )
      yield* deploy(right.name, { loops: [loop(keptId)], agents: {}, carried: [right, newer] }, { teamId })

      const scope = { workspaceId, teamId }
      const listings = yield* run(KitmanDb.use(db => loopListings(db, scope)))
      const agents = yield* run(KitmanDb.use(db => agentListings(db, scope)))

      expect(listings.team.filter(entry => entry.id === loopId)).toEqual([])
      expect(agents.team.filter(entry => entry.id === agentId)).toEqual([])
      expect(listings.team.filter(entry => entry.id === keptId).map(entry => entry.kit)).toEqual([right.name])
    })
  )

  it.live('orders pre-release versions by semver when keeping the higher copy', () =>
    Effect.gen(function* () {
      const sharedName = `${id}-pre`
      const loopId = `${id}-pre-loop`
      const first = yield* carried(`${id}-pre-a`, '1.0.0', [loopId])
      const second = yield* carried(`${id}-pre-b`, '1.0.0')
      const beta9 = yield* carried(sharedName, '1.0.0-beta.9')
      const beta10 = yield* carried(sharedName, '1.0.0-beta.10')

      yield* deploy(first.name, { loops: [loop(loopId)], agents: {}, carried: [first, beta9] }, { teamId })
      yield* deploy(second.name, { loops: [], agents: {}, carried: [second, beta10] }, { teamId })

      const pins = (yield* pinsOf((yield* admit(loopId)).id)).filter(pin => pin.name === sharedName)

      expect(pins.map(pin => [pin.version, pin.setupDigest])).toEqual([['1.0.0-beta.10', beta10.setup]])
    })
  )

  it.live('keeps the nearer Owner’s copy of a Kit a farther Owner carries at a higher version', () =>
    Effect.gen(function* () {
      const sharedName = `${id}-near`
      const loopId = `${id}-near-loop`
      const teamCopy = yield* carried(sharedName, '1.0.0')
      const workspaceCopy = yield* carried(sharedName, '2.0.0')
      const teamKit = yield* carried(`${id}-near-team`, '1.0.0', [loopId])
      const workspaceKit = yield* carried(`${id}-near-workspace`, '1.0.0')

      yield* deploy(teamKit.name, { loops: [loop(loopId)], agents: {}, carried: [teamKit, teamCopy] }, { teamId })
      yield* deploy(workspaceKit.name, { loops: [], agents: {}, carried: [workspaceKit, workspaceCopy] })

      const pins = (yield* pinsOf((yield* admit(loopId)).id)).filter(pin => pin.name === sharedName)

      expect(pins).toEqual([{ name: sharedName, version: '1.0.0', setupDigest: teamCopy.setup, layer: 'team' }])
    })
  )

  it.live('pins a dev Run to the dev version’s Kits where the deployed version’s would be', () =>
    Effect.gen(function* () {
      const kitName = `${id}-dev-kit`
      const loopId = `${id}-dev-loop`
      const deployed = yield* carried(kitName, '1.0.0', [loopId])
      yield* deploy(kitName, { loops: [loop(loopId)], agents: {}, carried: [deployed] }, { teamId })

      const dev = yield* carried(kitName, '1.0.1', [loopId])
      const digest = yield* upload()

      const version = yield* run(
        KitStore.use(store =>
          store.createDev({
            workspaceId,
            digest,
            declarations: { loops: [loop(loopId)], agents: {}, carried: [dev] },
            protocolVersion: 1,
            provenance: { clean: false },
            actor: author
          })
        )
      )

      const pins = yield* pinsOf((yield* admit(loopId, version.id)).id)

      expect(pins.filter(pin => pin.name === kitName)).toEqual([
        { name: kitName, version: '1.0.1', setupDigest: dev.setup, layer: 'team' }
      ])
      expect(pins.map(pin => pin.setupDigest)).not.toContain(deployed.setup)
    })
  )
})
