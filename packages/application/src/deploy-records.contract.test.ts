import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import {
  canonicalSha256,
  createId,
  LiveEventTypes,
  type DeployStatus,
  type RunnerCapabilities,
  type TriggerIngress
} from '@kitman/core'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  deploys,
  events,
  liveEvents,
  members,
  organizations,
  releases,
  repoBindings,
  runners,
  secrets,
  teamDeliverySettings,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import {
  deployTargetsOf,
  listDeploys,
  recordDeployIn,
  runningOn,
  setDeployTargetRunnersIn,
  setDeployTargetsIn
} from './deploy-records'
import { EventService, EventServiceLive } from './event.service'
import { ProgramEventsLive } from './program-events'
import { newTestKey } from './secret-keyring.fixture'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `deploy-records-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = id

const ada = UserId.make(`${id}-ada`)

const repoBindingId = `${id}-repo`

const secretRepoBindingId = `${id}-secret-repo`

/** The key the rotation test re-wraps every Secret in the shared database under, so it leaves this test's rows alone. */
const rewrappedKeyId = newTestKey.slice(0, newTestKey.indexOf(':'))

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

const eventService = EventServiceLive.pipe(
  Layer.provide(Layer.mergeAll(ProgramEventsLive.pipe(Layer.provide(database)), database))
)

const runtime = ManagedRuntime.make(Layer.mergeAll(database, eventService))

const run = <A, E>(effect: Effect.Effect<A, E, ManagedRuntime.ManagedRuntime.Services<typeof runtime>>) =>
  Effect.promise(() => runtime.runPromise(effect))

let teamId = ''

let secretTeamId = ''

const reader = () => ({ workspaceId, hiddenTeamIds: new Set([secretTeamId]) })

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
  yield* db.insert(members).values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

  const actor: Actor = { type: 'human', id: ada }
  const commands = yield* TeamCommands
  teamId = (yield* commands.createFirstTeam({ workspaceId, name: 'Platform', member: ada, actor })).id
  secretTeamId = (yield* commands.create({ workspaceId, name: 'Secret', creator: ada, actor })).id
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, secretTeamId))

  for (const [bindingId, owningTeam, name] of [
    [repoBindingId, teamId, 'platform'],
    [secretRepoBindingId, secretTeamId, 'secret']
  ] as const)
    yield* db.insert(repoBindings).values({
      id: bindingId,
      workspaceId,
      teamId: owningTeam,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      name,
      defaultTargetBranch: 'main',
      createdAt: now,
      updatedAt: now
    })

  yield* db
    .insert(teamDeliverySettings)
    .values({ teamId, workspaceId, defaultRepoBindingId: repoBindingId })
    .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { defaultRepoBindingId: repoBindingId } })

  yield* db.insert(releases).values({
    id: `${id}-release`,
    workspaceId,
    teamId,
    repoBindingId,
    tag: 'v1.0.0',
    version: '1.0.0',
    prerelease: false,
    revision: 'c1',
    source: 'forge',
    publishedAt: now
  })
})

/** A `deploy` Event a person's CI posts with `payload`. */
const deployIngress = (
  eventId: string,
  payload: JsonObject,
  occurredAt: string | undefined,
  inTeam: string | undefined
): TriggerIngress => {
  const at = toIso(wallClockMillis())

  return {
    event: {
      contractVersion: 'run.v1',
      id: eventId,
      workspaceId,
      ...(inTeam === undefined ? undefined : { teamId: inTeam }),
      sourceKind: 'manual',
      eventType: 'deploy',
      source: {
        kind: 'manual',
        actor: { actorType: 'human', actorId: ada },
        requestId: eventId,
        requestIdempotencyKey: eventId
      },
      auth: { mode: 'actor', actor: { actorType: 'human', actorId: ada } },
      correlation: {},
      occurredAt: occurredAt ?? at,
      receivedAt: at,
      ordering: { key: eventId, guarantee: 'arrival', gapPolicy: 'process_arrival' },
      payload: {
        schema: { kind: 'typebox_ref', name: 'deploy', version: '1', sha256: canonicalSha256('deploy') },
        data: payload,
        digest: canonicalSha256(payload)
      },
      deduplication: { scope: `deploy:${eventId}`, keyDigest: canonicalSha256(eventId), basis: 'actor_idempotency' },
      createdAt: at
    }
  }
}

const ingestIn = (inTeam: string | undefined, eventId: string, payload: JsonObject, occurredAt?: string) =>
  Effect.flatMap(EventService, service =>
    service.ingest({
      ingress: deployIngress(eventId, payload, occurredAt, inTeam),
      authorization: {
        workspaceId,
        ...(inTeam === undefined ? undefined : { teamId: inTeam }),
        actor: { actorType: 'human', actorId: ada },
        canWrite: true
      }
    })
  )

const ingest = (eventId: string, payload: JsonObject, occurredAt?: string) =>
  ingestIn(teamId, eventId, payload, occurredAt)

const deploysOf = (eventId: string) =>
  Effect.flatMap(KitmanDb, db => db.select().from(deploys).where(eq(deploys.eventId, eventId)))

/** The repositories a `deploy` Event with `payload`, in `inTeam`, recorded a Deploy on. */
const recordedOn = (inTeam: string | undefined, payload: JsonObject) =>
  Effect.gen(function* () {
    const eventId = `${id}-on-${createId()}`

    yield* ingestIn(inTeam, eventId, { tag: 'v1.0.0', target: 'elsewhere', ...payload })

    return (yield* deploysOf(eventId)).map(row => row.repoBindingId)
  })

const asOutsider = Effect.provideService(TeamReader, { person: `${id}-outsider` })

const setDefault = (ofTeam: string, defaultRepoBindingId: string | null) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .insert(teamDeliverySettings)
      .values({ teamId: ofTeam, workspaceId, defaultRepoBindingId })
      .onConflictDoUpdate({ target: teamDeliverySettings.teamId, set: { defaultRepoBindingId } })
  )

const setStatus = (bindingId: string, status: 'active' | 'disabled') =>
  Effect.flatMap(KitmanDb, db => db.update(repoBindings).set({ status }).where(eq(repoBindings.id, bindingId)))

const finishedOf = (deployId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db
      .select({ payload: events.payloadJson })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, workspaceId),
          eq(events.eventType, 'deploy.finished'),
          sql`${events.subjectJson} ->> 'id' = ${deployId}`
        )
      )
  )

/** Records a Deploy as a `deploy` Event of its own would, at `minute` past the hour. */
const recorded = (target: string, tag: string, status: DeployStatus, minute: number, bindingId = repoBindingId) =>
  Effect.flatMap(KitmanDb, db =>
    db.transaction(tx =>
      recordDeployIn(tx, {
        workspaceId,
        teamId: bindingId === repoBindingId ? teamId : secretTeamId,
        repoBindingId: bindingId,
        target,
        tag,
        revision: `${tag}-sha`,
        status,
        sourceKey: `event:${id}-${target}-${tag}-${status}`,
        eventId: `${id}-${target}-${tag}-${status}`,
        deployedAt: toDate(Date.UTC(2026, 10, 1, 12, minute))
      })
    )
  )

contract('Deploy records against Postgres', () => {
  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.effect('a deploy Event that names no target records a Deploy to production, and deploy.finished once', () =>
    Effect.gen(function* () {
      const eventId = `${id}-ci-1`

      yield* run(ingest(eventId, { tag: 'v1.0.0', status: 'success' }))
      yield* run(ingest(eventId, { tag: 'v1.0.0', status: 'success' }))

      const rows = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(deploys).where(eq(deploys.eventId, eventId)))
      )

      expect(rows).toMatchObject([
        {
          repoBindingId,
          teamId,
          target: 'production',
          tag: 'v1.0.0',
          revision: 'c1',
          status: 'deployed',
          source: 'event',
          runId: null
        }
      ])

      expect(yield* run(finishedOf(rows[0]?.id ?? ''))).toEqual([
        {
          payload: {
            deployId: rows[0]?.id,
            repoBindingId,
            repository: 'acme/platform',
            target: 'production',
            tag: 'v1.0.0',
            revision: 'c1',
            status: 'deployed'
          }
        }
      ])
    })
  )

  it.effect('a deploy Event records against the target it names, on the repository it names', () =>
    Effect.gen(function* () {
      const eventId = `${id}-ci-2`

      yield* run(
        ingest(eventId, {
          tag: 'v2.0.0-rc.1',
          status: 'failed',
          target: 'staging',
          repository: 'Acme/Platform',
          revision: 'r2',
          detail: 'Health check timed out'
        })
      )

      const rows = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(deploys).where(eq(deploys.eventId, eventId)))
      )

      expect(rows).toMatchObject([
        { target: 'staging', tag: 'v2.0.0-rc.1', revision: 'r2', status: 'failed', detail: 'Health check timed out' }
      ])
    })
  )

  it.effect('a deploy Event never records on a repository its poster may not see', () =>
    Effect.gen(function* () {
      const eventId = `${id}-ci-hidden`

      yield* run(ingest(eventId, { tag: 'v1.0.0', status: 'success', repository: 'acme/secret' }).pipe(asOutsider))

      expect(
        yield* run(Effect.flatMap(KitmanDb, db => db.select().from(deploys).where(eq(deploys.eventId, eventId))))
      ).toEqual([])
    })
  )

  it.effect.each([
    { target: { name: 'staging' } },
    { target: ['staging'] },
    { target: 7 },
    { target: 'two words' },
    { target: ' ' },
    { repository: 7 },
    { repository: ['acme/platform'] },
    { repository: 'platform' },
    { repository: 'acme/unknown' },
    { repoBindingId: 7 },
    { repoBindingId: { id: 'repo' } },
    { repoBindingId: 'unknown' },
    { status: 'running' },
    { status: true },
    { tag: ' ' }
  ])('a deploy Event with %j records nothing', payload =>
    Effect.gen(function* () {
      expect(yield* run(recordedOn(teamId, payload))).toEqual([])
    })
  )

  it.effect('a deploy Event with null where it names nothing takes the defaults, as with nothing there', () =>
    Effect.gen(function* () {
      const eventId = `${id}-ci-null`

      yield* run(ingest(eventId, { tag: 'v1.0.0', target: null, repository: null, repoBindingId: null, status: null }))

      expect(yield* run(deploysOf(eventId))).toMatchObject([
        { repoBindingId, target: 'production', status: 'deployed' }
      ])
    })
  )

  it.effect("a deploy Event in CI's own word for a failure leaves what its target runs", () =>
    Effect.gen(function* () {
      yield* run(ingest(`${id}-ci-words-1`, { tag: 'v1.0.0', target: 'words', status: 'success' }))
      yield* run(ingest(`${id}-ci-words-2`, { tag: 'v1.1.0', target: 'words', status: 'failure' }))

      expect(yield* run(deploysOf(`${id}-ci-words-2`))).toMatchObject([{ status: 'failed' }])
      expect(
        (yield* run(Effect.flatMap(KitmanDb, db => db.transaction(tx => runningOn(tx, repoBindingId, 'words')))))?.tag
      ).toBe('v1.0.0')
    })
  )

  it.effect('a deploy Event names its repository by id, never a disabled one', () =>
    Effect.gen(function* () {
      const byId = recordedOn(teamId, { repoBindingId: secretRepoBindingId })
      const byName = recordedOn(teamId, { repository: 'acme/secret' })

      expect(yield* run(byId)).toEqual([secretRepoBindingId])
      expect(yield* run(byName)).toEqual([secretRepoBindingId])
      expect(yield* run(byId.pipe(asOutsider))).toEqual([])

      yield* run(setStatus(secretRepoBindingId, 'disabled'))
      expect(yield* run(byId)).toEqual([])
      expect(yield* run(byName)).toEqual([])
      yield* run(setStatus(secretRepoBindingId, 'active'))
    })
  )

  it.effect("a deploy Event that names no repository takes its Team's, as a Run does, or records nothing", () =>
    Effect.gen(function* () {
      const inTeam = recordedOn(teamId, {})
      const inSecretTeam = recordedOn(secretTeamId, {})

      const commands = yield* run(Effect.service(TeamCommands))

      const { id: bareTeamId } = yield* run(
        commands.create({ workspaceId, name: 'Bare', creator: ada, actor: { type: 'human', id: ada } })
      )

      // With no default, a Team takes the repository it owns, though the Workspace has others.
      expect(yield* run(inSecretTeam)).toEqual([secretRepoBindingId])
      expect(yield* run(recordedOn(bareTeamId, {}))).toEqual([])

      // A default the poster may not see, or that is disabled, gives way to no other repository.
      yield* run(setDefault(teamId, secretRepoBindingId))
      expect(yield* run(inTeam)).toEqual([secretRepoBindingId])
      expect(yield* run(inTeam.pipe(asOutsider))).toEqual([])
      yield* run(setStatus(secretRepoBindingId, 'disabled'))
      expect(yield* run(inTeam)).toEqual([])

      // The Workspace's only repository is another Team's.
      expect(yield* run(recordedOn(bareTeamId, {}))).toEqual([])

      yield* run(setStatus(secretRepoBindingId, 'active'))
      yield* run(setDefault(teamId, repoBindingId))
    })
  )

  it.effect(
    "a deploy Event in no Team takes the Workspace's only repository, counting those its poster cannot see",
    () =>
      Effect.gen(function* () {
        const inNoTeam = recordedOn(undefined, {})

        expect(yield* run(inNoTeam)).toEqual([])
        expect(yield* run(inNoTeam.pipe(asOutsider))).toEqual([])

        yield* run(setStatus(secretRepoBindingId, 'disabled'))
        expect(yield* run(inNoTeam)).toEqual([repoBindingId])
        yield* run(setStatus(secretRepoBindingId, 'active'))
      })
  )

  it.effect('names neither the Run or Event of a Team the reader may not see, nor what it said', () =>
    Effect.gen(function* () {
      const eventId = `${id}-ci-masked`

      yield* run(
        ingestIn(secretTeamId, eventId, {
          tag: 'v1.0.0',
          target: 'masked',
          repoBindingId,
          detail: 'Launch codename Osprey'
        })
      )

      const seen = (hiddenTeamIds: readonly string[]) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const as = { workspaceId, hiddenTeamIds: new Set(hiddenTeamIds) }
                const listed = yield* listDeploys(tx, as, { target: 'masked' })
                const targets = yield* deployTargetsOf(tx, as, repoBindingId)

                return [...listed.items, targets?.targets.find(target => target.target === 'masked')?.latest]
              })
            )
          )
        )

      for (const deploy of yield* seen([])) {
        expect(deploy).toMatchObject({ teamId: secretTeamId, eventId, detail: 'Launch codename Osprey' })
      }

      const masked = yield* seen([secretTeamId])

      expect(masked).toHaveLength(2)

      for (const deploy of masked) {
        expect(deploy).toMatchObject({
          target: 'masked',
          tag: 'v1.0.0',
          status: 'deployed',
          repository: 'acme/platform'
        })
        expect(deploy?.teamId).toBeUndefined()
        expect(deploy?.eventId).toBeUndefined()
        expect(deploy?.detail).toBeUndefined()
      }
    })
  )

  it.effect('a deploy Event whose clock runs ahead leaves later deploys newer', () =>
    Effect.gen(function* () {
      const eventId = `${id}-ci-ahead`

      yield* run(ingest(eventId, { tag: 'v1.0.0', target: 'ahead' }, toIso(wallClockMillis() + 86_400_000)))

      const [row] = yield* run(
        Effect.flatMap(KitmanDb, db => db.select().from(deploys).where(eq(deploys.eventId, eventId)))
      )

      expect(row?.deployedAt.getTime()).toBeLessThanOrEqual(wallClockMillis())
    })
  )

  it.effect('a failed deploy leaves what a target runs, and a rollback sets it to the tag rolled back to', () =>
    Effect.gen(function* () {
      const running = (target: string) =>
        run(Effect.flatMap(KitmanDb, db => db.transaction(tx => runningOn(tx, repoBindingId, target))))

      expect(yield* running('eu')).toBeUndefined()

      yield* run(recorded('eu', 'v3.0.0', 'deployed', 1))
      expect(yield* running('eu')).toEqual({ tag: 'v3.0.0', revision: 'v3.0.0-sha', since: '2026-11-01T12:01:00.000Z' })

      yield* run(recorded('eu', 'v3.1.0', 'failed', 2))
      yield* run(recorded('eu', 'v3.2.0', 'rollback_failed', 3))
      expect((yield* running('eu'))?.tag).toBe('v3.0.0')

      yield* run(recorded('eu', 'v2.9.0', 'rolled_back', 4))
      expect(yield* running('eu')).toEqual({ tag: 'v2.9.0', revision: 'v2.9.0-sha', since: '2026-11-01T12:04:00.000Z' })
    })
  )

  it.effect('lists the targets a repository orders first, then the others a Deploy named', () =>
    Effect.gen(function* () {
      yield* run(recorded('us', 'v4.0.0', 'failed', 5))

      const set = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx => setDeployTargetsIn(tx, reader(), repoBindingId, ['staging', 'eu', 'staging', 'canary']))
        )
      )

      expect(set?.order).toEqual(['staging', 'eu', 'canary'])
      expect(set?.targets.map(target => [target.target, target.listed, target.running?.tag ?? null])).toEqual([
        ['staging', true, null],
        ['eu', true, 'v2.9.0'],
        ['canary', true, null],
        ['ahead', false, 'v1.0.0'],
        ['elsewhere', false, 'v1.0.0'],
        ['masked', false, 'v1.0.0'],
        ['production', false, 'v1.0.0'],
        ['us', false, null],
        ['words', false, 'v1.0.0']
      ])
      expect(set?.targets.find(target => target.target === 'us')?.latest).toMatchObject({
        tag: 'v4.0.0',
        status: 'failed',
        repository: 'acme/platform'
      })
    })
  )

  it.effect('leaves out a repository the reader may not see', () =>
    Effect.gen(function* () {
      yield* run(recorded('production', 'v9.0.0', 'deployed', 6, secretRepoBindingId))

      const listed = yield* run(Effect.flatMap(KitmanDb, db => db.transaction(tx => listDeploys(tx, reader()))))

      expect(listed.items.length).toBeGreaterThan(0)
      expect(listed.items.every(deploy => deploy.repoBindingId === repoBindingId)).toBe(true)

      const everyone = { workspaceId, hiddenTeamIds: new Set<string>() }

      const all = yield* run(
        Effect.flatMap(KitmanDb, db => db.transaction(tx => listDeploys(tx, everyone, { target: 'production' })))
      )

      expect(new Set(all.items.map(deploy => deploy.repository))).toEqual(new Set(['acme/platform', 'acme/secret']))

      const hidden = yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.all([
            db.transaction(tx => deployTargetsOf(tx, reader(), secretRepoBindingId)),
            db.transaction(tx => setDeployTargetsIn(tx, reader(), secretRepoBindingId, ['production']))
          ])
        )
      )

      expect(hidden).toEqual([undefined, undefined])
    })
  )

  describe('the Runners a target names', () => {
    const registered = (
      name: string,
      runner: Partial<typeof runners.$inferInsert> = {},
      ofWorkspace: string = workspaceId
    ) =>
      Effect.flatMap(KitmanDb, db =>
        Effect.gen(function* () {
          const now = toDate(wallClockMillis())
          const runnerId = `${id}-${name}`

          yield* db.insert(agentHosts).values({ id: `${runnerId}-host`, createdAt: now, updatedAt: now })
          yield* db.insert(agents).values({
            id: `${runnerId}-agent`,
            name,
            hostId: `${runnerId}-host`,
            mode: 'autonomous',
            publicKey: '{}',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(runners).values({
            id: runnerId,
            workspaceId: ofWorkspace,
            agentIdentityId: `${runnerId}-agent`,
            scopeKind: 'workspace',
            teamAccessMode: 'all',
            name,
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
            createdAt: now,
            updatedAt: now,
            ...runner
          })

          return runnerId
        })
      )

    const named = (target: string, runnerIds: readonly string[], userId?: string, bindingId = repoBindingId) =>
      Effect.flatMap(KitmanDb, db =>
        db.transaction(tx =>
          setDeployTargetRunnersIn(tx, reader(), { repoBindingId: bindingId, target, runnerIds, userId })
        )
      )

    const runnersOf = (targets: Effect.Success<ReturnType<typeof named>>, target: string) =>
      targets?.targets.find(state => state.target === target)?.runners

    it.effect('are shown by name, each target its own, and none leaves it as it was', () =>
      Effect.gen(function* () {
        const eu = yield* run(registered('fleet-eu'))
        const us = yield* run(registered('fleet-us'))

        yield* run(
          Effect.all([named('fleet', [eu, us, eu]), named('spare', [us]), named('third', [eu])], {
            concurrency: 'unbounded'
          })
        )
        const set = yield* run(named('third', []))

        expect(runnersOf(set, 'fleet')).toEqual([
          { id: eu, name: 'fleet-eu' },
          { id: us, name: 'fleet-us' }
        ])
        expect(runnersOf(set, 'spare')).toEqual([{ id: us, name: 'fleet-us' }])
        expect(set?.targets.map(target => target.target)).not.toContain('third')
        expect(set?.targets.find(target => target.target === 'production')).not.toHaveProperty('runners')
        expect(yield* run(named('fleet', [eu], undefined, secretRepoBindingId))).toBeUndefined()
      })
    )

    it.effect('show their role, what their machines accept, and what those must accept', () =>
      Effect.gen(function* () {
        const accepting = (name: string, acceptedDeploys: RunnerCapabilities['acceptedDeploys'], role?: 'deploy') =>
          run(
            registered(name, {
              ...(role === undefined ? undefined : { role }),
              capabilitiesJson: {
                harnesses: [],
                configWriters: [],
                sandboxBackends: [],
                deliveryTools: [],
                bun: { available: true },
                secretProviderTypes: [],
                resourceLimits: {},
                ...(acceptedDeploys === undefined ? undefined : { acceptedDeploys })
              }
            })
          )

        const app = { host: 'gitlab.com', path: 'acme/platform' }
        const ready = yield* accepting('ready', [{ ...app, target: 'vault', variables: ['NPM_TOKEN'] }], 'deploy')
        const elsewhere = yield* accepting('elsewhere', [{ ...app, target: 'staging' }])
        const gone = yield* accepting('gone', undefined)

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.insert(secrets).values(
              [
                { name: 'NPM_TOKEN', teamId: null, deployTarget: 'vault' },
                { name: 'HIDDEN_KEY', teamId: secretTeamId, deployTarget: 'vault' },
                { name: 'OTHER_KEY', teamId: null, deployTarget: 'staging' }
              ].map(secret => ({
                ...secret,
                id: createId(),
                workspaceId,
                deployRepoBindingId: repoBindingId,
                ciphertext: 'x',
                wrappedKey: 'x',
                keyId: rewrappedKeyId,
                setByActorType: 'human' as const,
                setByActorId: ada,
                setAt: toDate(wallClockMillis())
              }))
            )
          )
        )
        yield* run(named('vault', [ready, elsewhere, gone]))
        yield* run(
          Effect.flatMap(KitmanDb, db => db.update(runners).set({ status: 'disabled' }).where(eq(runners.id, gone)))
        )

        const targets = yield* run(
          Effect.flatMap(KitmanDb, db => db.transaction(tx => deployTargetsOf(tx, reader(), repoBindingId)))
        )

        expect(runnersOf(targets, 'vault')).toEqual([
          { id: ready, name: 'ready', role: 'deploy', accepts: ['NPM_TOKEN'] },
          { id: elsewhere, name: 'elsewhere' },
          { id: gone, name: 'gone', outOfReach: true }
        ])
        expect(targets?.targets.find(state => state.target === 'vault')?.consent).toEqual({
          repository: 'gitlab.com/acme/platform',
          variables: ['NPM_TOKEN']
        })
      })
    )

    it.effect('may be named for a target called as an object property is', () =>
      Effect.gen(function* () {
        const eu = yield* run(registered('fleet-object'))

        expect(runnersOf(yield* run(named('constructor', [eu])), 'constructor')).toEqual([
          { id: eu, name: 'fleet-object' }
        ])
        expect(runnersOf(yield* run(named('constructor', [])), 'constructor')).toBeUndefined()
      })
    )

    it.effect('must be of the Workspace and serve the repository, and a personal one its owner names', () =>
      Effect.gen(function* () {
        const elsewhere = `${id}-elsewhere`
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .insert(organizations)
              .values({ id: elsewhere, name: 'Elsewhere', slug: elsewhere, createdAt: toDate(wallClockMillis()) })
          )
        )
        const foreign = yield* run(registered('foreign', {}, elsewhere))
        const removed = yield* run(registered('removed', { status: 'disabled' }))
        const teamless = yield* run(registered('teamless', { teamAccessMode: 'selected' }))
        const laptop = yield* run(registered('laptop', { scopeKind: 'personal', ownerUserId: ada }))
        const machine = yield* run(registered('machine', { scopeKind: 'personal', ownerUserId: ada, role: 'deploy' }))

        const refused = (runnerId: string) =>
          run(Effect.flip(named('strict', [runnerId], `${id}-another-admin`))).pipe(
            Effect.map(error => ('code' in error ? error.code : undefined))
          )

        expect(yield* refused(foreign)).toBe('deploy_runner_unknown')
        expect(yield* refused(removed)).toBe('deploy_runner_unknown')
        expect(yield* refused(teamless)).toBe('deploy_runner_out_of_reach')
        expect(yield* refused(laptop)).toBe('deploy_runner_personal')

        expect(runnersOf(yield* run(named('strict', [laptop], ada)), 'strict')).toHaveLength(1)
        // One already named stays, whoever adds another.
        expect(runnersOf(yield* run(named('strict', [laptop, machine], `${id}-another-admin`)), 'strict')).toHaveLength(
          2
        )
      })
    )
  })

  it.effect('has Tasks read again as what a target runs changes, or the order its repository lists it in', () =>
    Effect.gen(function* () {
      const announced = run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ keys: liveEvents.invalidationKeys })
            .from(liveEvents)
            .where(
              and(eq(liveEvents.workspaceId, workspaceId), eq(liveEvents.type, LiveEventTypes.TaskDeliveryChanged))
            )
        )
      )

      const before = (yield* announced).length
      const since = Effect.map(announced, rows => rows.slice(before))
      const told = { keys: [`workspace:${workspaceId}`] }

      yield* run(recorded('told', 'v5.0.0', 'deployed', 1))
      yield* run(recorded('told', 'v5.0.0', 'deployed', 1))
      expect(yield* since).toEqual([told])

      yield* run(recorded('told', 'v5.1.0', 'failed', 2))
      yield* run(recorded('told', 'v5.1.0', 'rollback_failed', 3))
      expect(yield* since).toEqual([told])

      yield* run(recorded('told', 'v4.9.0', 'rolled_back', 4))
      expect(yield* since).toEqual([told, told])

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx => setDeployTargetsIn(tx, reader(), repoBindingId, ['told', 'production']))
        )
      )
      expect(yield* since).toEqual([told, told, told])
    })
  )
})
