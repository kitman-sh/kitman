import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  teams,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  runVerifications,
  stepAttempts,
  users,
  workUnits
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { type KitmanClientError, KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { eq, sql } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = createId()

const workspaceId = `${id}-workspace`

const platform = `${id}-platform`

const website = `${id}-website`

const ada = `${id}-ada`

const bob = `${id}-bob`

const laptop = `${id}-laptop`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

/** Sign-in stubbed: the bearer token is the person's id. */
const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: () => Promise.resolve(null)
  }
}

const app = Effect.gen(function* () {
  const context = yield* Effect.context<never>()

  // SAFETY: the stub covers the auth calls the routes under test make.
  return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
})

const started = Effect.runSync(Effect.cached(Effect.promise(() => runtime.runPromise(app))))

const handle = (request: Request) => Effect.runPromise(started).then(api => api.handle(request))

const as = (userId: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${userId}` },
    fetch: Object.assign((input: RequestInfo | URL, init?: RequestInit) => handle(new Request(input, init)), {
      preconnect: () => {}
    })
  })

const now = toDate(wallClockMillis())

const insert = <A, E>(write: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(Effect.flatMap(KitmanDb, write))

const refusal = <A>(request: Effect.Effect<A, KitmanClientError>) =>
  Effect.flip(request).pipe(Effect.map(error => ({ status: error.status, message: error.responseMessage })))

const adasLaptop = () =>
  as(ada)
    .listRunners(workspaceId)
    .pipe(Effect.map(list => list.items.find(runner => runner.id === laptop)))

/** When a Runner may last have lost reach to the Workspace's work. */
const reachChangedAt = insert(db =>
  db
    .select({ at: organizations.runnerReachChangedAt })
    .from(organizations)
    .where(eq(organizations.id, workspaceId))
    .pipe(Effect.map(([workspace]) => workspace?.at?.getTime()))
)

contract('Runner access over HTTP on real PostgreSQL', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

  it.effect('the owner of a personal Runner narrows it to selected Teams and grants and revokes them', () =>
    Effect.gen(function* () {
      yield* insert(db =>
        Effect.gen(function* () {
          yield* db.insert(organizations).values({ id: workspaceId, name: 'Access', slug: workspaceId, createdAt: now })

          for (const person of [ada, bob])
            yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })

          for (const person of [ada, bob])
            yield* db.insert(members).values({
              id: `${person}-member`,
              organizationId: workspaceId,
              userId: person,
              role: 'member',
              createdAt: now
            })

          for (const [teamId, name] of [
            [platform, 'Platform'],
            [website, 'Website']
          ] as const)
            yield* db.insert(teams).values({ id: teamId, organizationId: workspaceId, name: name, createdAt: now })
          yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
          yield* db.insert(agents).values({
            id: `${laptop}-agent`,
            name: 'runner',
            hostId: `${id}-host`,
            mode: 'autonomous',
            publicKey: '{}',
            metadata: encodeJsonStringSync({ workspaceId, runnerId: laptop }),
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(runners).values({
            id: laptop,
            workspaceId,
            agentIdentityId: `${laptop}-agent`,
            scopeKind: 'personal',
            ownerUserId: ada,
            teamAccessMode: 'all',
            name: 'build-box',
            status: 'active',
            capabilitiesJson: {
              harnesses: ['claude'],
              configWriters: [],
              sandboxBackends: [],
              deliveryTools: [],
              bun: { available: true },
              secretProviderTypes: []
            },
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now
          })
        })
      )

      expect((yield* adasLaptop())?.ownership).toEqual({ kind: 'personal', ownerUserId: ada, teamAccess: 'all' })

      expect(yield* refusal(as(ada).addRunnerTeamGrant(laptop, { teamId: platform }))).toEqual({
        status: 409,
        message:
          'build-box already reaches every Team its owner can access. Switch it to selected Teams before granting one.'
      })

      yield* as(ada).rescopeRunner(laptop, {
        ownership: { kind: 'personal', ownerUserId: ada, teamAccess: 'all' }
      })
      expect(yield* reachChangedAt).toBeUndefined()

      const narrowed = yield* as(ada).rescopeRunner(laptop, {
        ownership: { kind: 'personal', ownerUserId: ada, teamAccess: 'selected' }
      })

      expect(narrowed.ownership).toEqual({ kind: 'personal', ownerUserId: ada, teamAccess: 'selected' })
      expect(narrowed.teamGrantIds).toEqual([])

      const narrowedAt = yield* reachChangedAt
      const [stored] = yield* insert(db => db.select().from(runners).where(eq(runners.id, laptop)))
      expect(narrowedAt).toBeGreaterThanOrEqual(now.getTime())
      expect(stored?.reachChangedAt?.getTime()).toBe(narrowedAt)

      const grant = yield* as(ada).addRunnerTeamGrant(laptop, { teamId: platform })
      expect(yield* reachChangedAt).toBe(narrowedAt)

      expect(grant).toMatchObject({ runnerId: laptop, teamId: platform })
      expect((yield* adasLaptop())?.teamGrantIds).toEqual([platform])

      expect(yield* refusal(as(bob).addRunnerTeamGrant(laptop, { teamId: website }))).toEqual({
        status: 403,
        message: "Only build-box's owner or a Workspace admin can change its Team access."
      })

      expect(
        yield* refusal(as(ada).rescopeRunner(laptop, { ownership: { kind: 'workspace', teamAccess: 'all' } }))
      ).toEqual({ status: 403, message: 'Only a Workspace admin can change who owns build-box.' })

      expect(yield* as(ada).removeRunnerTeamGrant(laptop, platform)).toEqual({ removed: true })
      expect(yield* reachChangedAt).toBeGreaterThan(narrowedAt ?? Infinity)
      expect((yield* adasLaptop())?.teamGrantIds).toEqual([])
    })
  )

  it.effect('the owner renames and removes a personal Runner, and nobody else may', () =>
    Effect.gen(function* () {
      expect(yield* refusal(as(bob).updateRunner(laptop, { name: 'bobs-desktop' }))).toEqual({
        status: 403,
        message: "Only build-box's owner or a Workspace admin can change it."
      })

      expect((yield* as(ada).updateRunner(laptop, { name: '  ada-desktop ' })).name).toBe('ada-desktop')

      expect(yield* refusal(as(bob).removeRunner(laptop))).toEqual({
        status: 403,
        message: "Only ada-desktop's owner or a Workspace admin can change it."
      })

      const before = yield* reachChangedAt
      expect(yield* as(ada).removeRunner(laptop)).toEqual({ removed: true })
      expect(yield* reachChangedAt).toBeGreaterThan(before ?? Infinity)
      expect(yield* adasLaptop()).toBeUndefined()
      expect(yield* refusal(as(ada).removeRunner(laptop))).toMatchObject({ status: 404 })
    })
  )
  it.effect("shows the work holding each visible Runner's slots now, and how many slots its live replicas have", () =>
    Effect.gen(function* () {
      const workspace = `${id}-activity`
      const [olive, member, other] = [`${id}-olive`, `${id}-member`, `${id}-other`]
      const [build, othersLaptop, ci] = [`${id}-build`, `${id}-others-laptop`, `${id}-ci`]
      const at = (seconds: number) => toDate(wallClockMillis() + seconds * 1000)

      yield* insert(db =>
        Effect.gen(function* () {
          yield* db.insert(organizations).values({ id: workspace, name: 'Activity', slug: workspace, createdAt: now })

          for (const [person, role] of [
            [olive, 'owner'],
            [member, 'member'],
            [other, 'member']
          ] as const) {
            yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
            yield* db
              .insert(members)
              .values({ id: `${person}-member`, organizationId: workspace, userId: person, role, createdAt: now })
          }

          yield* db.insert(agentHosts).values({ id: `${workspace}-host`, createdAt: now, updatedAt: now })

          for (const [runner, owner, slots] of [
            [build, undefined, 2],
            [othersLaptop, other, 1],
            [ci, undefined, 1]
          ] as const) {
            yield* db.insert(agents).values({
              id: `${runner}-agent`,
              name: 'runner',
              hostId: `${workspace}-host`,
              mode: 'autonomous',
              publicKey: '{}',
              metadata: encodeJsonStringSync({ workspaceId: workspace, runnerId: runner }),
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(runners).values({
              id: runner,
              workspaceId: workspace,
              agentIdentityId: `${runner}-agent`,
              scopeKind: owner === undefined ? 'workspace' : 'personal',
              ...(owner === undefined ? undefined : { ownerUserId: owner }),
              teamAccessMode: 'all',
              name: runner,
              status: 'active',
              capabilitiesJson: {
                harnesses: ['claude'],
                configWriters: [],
                sandboxBackends: [],
                deliveryTools: [],
                bun: { available: true },
                secretProviderTypes: []
              },
              lastHeartbeatAt: now,
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(runnerReplicas).values({
              id: `${runner}-replica`,
              workspaceId: workspace,
              runnerId: runner,
              name: 'replica-1',
              status: 'active',
              healthStatus: 'healthy',
              drainState: 'accepting',
              capacityJson: { ioConcurrency: slots, computeConcurrency: slots },
              lastHeartbeatAt: at(0),
              createdAt: now,
              updatedAt: now
            })
          }

          // A replica the build Runner left when it restarted: still active, but its slots are not in use.
          yield* db.insert(runnerReplicas).values({
            id: `${build}-left-replica`,
            workspaceId: workspace,
            runnerId: build,
            name: 'replica-0',
            status: 'active',
            healthStatus: 'healthy',
            drainState: 'accepting',
            capacityJson: { ioConcurrency: 1, computeConcurrency: 1 },
            lastHeartbeatAt: at(-600),
            createdAt: now,
            updatedAt: now
          })
        })
      )

      const team = yield* as(olive).createTeam(workspace, { name: 'Kit', key: 'KIT' })
      const task = yield* as(olive).createTeamTask(workspace, { teamId: team.id, title: 'Restore the load view' })
      const run = `${workspace}-run`

      yield* insert(db =>
        Effect.gen(function* () {
          yield* db.insert(runs).values({
            id: run,
            workspaceId: workspace,
            taskId: task.id,
            loopId: 'build',
            resourceVersion: 1,
            claimable: false,
            status: 'running',
            // SAFETY: nothing here reads the Run's trigger.
            triggerJson: {} as never,
            // SAFETY: nor its state.
            stateJson: {} as never,
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(workUnits).values({
            id: `${run}-orchestration`,
            workspaceId: workspace,
            runId: run,
            kind: 'orchestration',
            leaseRunnerReplicaId: `${build}-replica`,
            leaseExpiresAt: at(60)
          })

          for (const [stepKey, status, replica, expires] of [
            ['build', 'running', build, 60],
            ['review', 'waiting', build, -60],
            ['grill', 'completed', build, 60],
            ['verify', 'running', othersLaptop, 60]
          ] as const) {
            yield* db.insert(stepAttempts).values({
              id: `${run}-${stepKey}`,
              workspaceId: workspace,
              runId: run,
              stepKey,
              sequence: 1,
              required: true,
              attempt: 1,
              // SAFETY: nothing here reads the attempt's manifest.
              inputManifestJson: {} as never,
              // SAFETY: nor its execution.
              executionJson: {} as never,
              status,
              createdAt: now,
              updatedAt: now
            })
            yield* db.insert(workUnits).values({
              id: `${run}-${stepKey}`,
              workspaceId: workspace,
              runId: run,
              kind: 'agent_step',
              status: status === 'completed' ? 'completed' : 'active',
              leaseRunnerReplicaId: `${replica}-replica`,
              leaseExpiresAt: at(expires)
            })
          }

          // The build Step's agent runs two checks; the others hold nothing here, or a lease that has ended.
          yield* db
            .update(runnerReplicas)
            .set({
              telemetryJson: {
                stepChecks: [`${run}-build`, `${run}-build`, `${run}-review`, `${run}-verify`, 'unknown']
              }
            })
            .where(eq(runnerReplicas.id, `${build}-replica`))

          yield* db
            .insert(teams)
            .values({ id: `${workspace}-team`, organizationId: workspace, name: 'platform', createdAt: now })
          yield* db.insert(repoBindings).values({
            id: `${workspace}-repo`,
            workspaceId: workspace,
            teamId: `${workspace}-team`,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: 'acme',
            name: 'platform',
            defaultTargetBranch: 'master',
            deployTargetRunnersJson: { named: [build] },
            createdAt: now,
            updatedAt: now
          })

          yield* db
            .update(runners)
            .set({
              capabilitiesJson: sql`${runners.capabilitiesJson} || '{"resolve":true,"resolveBesideSlots":true,"unnamedDeployBesideSlots":true}'::jsonb`
            })
            .where(eq(runners.id, build))

          const resolve = { resolveJson: { revisions: ['origin/main'] } }
          const deploy = { deployJson: { tag: 'v1.0.0' } }

          const deployNamed = {
            commandJson: { run: 'deploy', args: [], env: { KITMAN_DEPLOY_TARGET: 'named' } }
          }

          for (const [step, status, replica, work] of [
            ['verify', 'waiting', ci, {}],
            ['lint', 'completed', ci, {}],
            ['pin-in-slot', 'waiting', ci, resolve],
            ['pin-beside-slots', 'waiting', build, resolve],
            ['deploy-in-slot', 'waiting', ci, deploy],
            ['deploy-beside-slots', 'waiting', build, deploy],
            ['deploy-named', 'waiting', build, deployNamed]
          ] as const) {
            yield* db.insert(runVerifications).values({
              id: `${run}-${step}-verification`,
              workspaceId: workspace,
              teamId: `${workspace}-team`,
              runId: run,
              repoBindingId: `${workspace}-repo`,
              step,
              deferredName: `${step}/${step}`,
              revision: 'head',
              checksJson: [],
              ...work,
              status
            })
            yield* db.insert(workUnits).values({
              id: `${run}-${step}-verification`,
              workspaceId: workspace,
              teamId: `${workspace}-team`,
              runId: run,
              kind: 'verification',
              status: status === 'completed' ? 'completed' : 'active',
              leaseRunnerReplicaId: `${replica}-replica`,
              leaseExpiresAt: at(60)
            })
          }
        })
      )

      const onTask = { id: task.id, taskKey: task.key, title: 'Restore the load view' }
      const work = { runId: run, task: onTask, projectedStatus: expect.objectContaining({ entity: 'run' }) }

      const seenByMember = (yield* as(member).listRunnerActivity(workspace)).items

      expect(seenByMember).toHaveLength(2)
      expect(seenByMember).toEqual(
        expect.arrayContaining([
          {
            runnerId: build,
            working: [
              work,
              { ...work, stepKey: 'build' },
              { ...work, stepKey: 'deploy-beside-slots', besideSlots: true },
              { ...work, stepKey: 'deploy-named', besideSlots: true },
              { ...work, stepKey: 'build', agentChecks: true },
              { ...work, stepKey: 'build', agentChecks: true }
            ],
            capacitySlots: 4
          },
          {
            runnerId: ci,
            working: [
              { ...work, stepKey: 'verify' },
              { ...work, stepKey: 'pin-in-slot' },
              { ...work, stepKey: 'deploy-in-slot' }
            ],
            capacitySlots: 2
          }
        ])
      )

      expect((yield* as(olive).listRunnerActivity(workspace)).items).toContainEqual({
        runnerId: othersLaptop,
        working: [{ ...work, stepKey: 'verify' }],
        capacitySlots: 2
      })
    })
  )
})
