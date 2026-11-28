import { describe, expect, it } from '@effect/vitest'
import { CredentialEncryptionService, KitmanDb, KitStore } from '@kitman/application'
import { createId, defaultKitName, type WorkspaceSetup } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  approvedVerifications,
  integrations,
  invitations,
  members,
  organizations,
  teams,
  repoBindings,
  runners,
  runs,
  shippedKits,
  users
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as ConfigProvider from 'effect/ConfigProvider'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `workspace-setup-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const ada = `${id}-ada`

const bob = `${id}-bob`

const otherWorkspaceId = `${id}-other-workspace`

const outsider = `${id}-outsider`

const runtime = ManagedRuntime.make(
  Layer.merge(AppLayer, AppConfigLive).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: 'http://localhost:3000',
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
          // Refuses connections, so nothing here may fetch from npm.
          NPM_CONFIG_REGISTRY: 'http://127.0.0.1:9'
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

const runner = (input: { readonly id: string; readonly owner?: string; readonly heartbeat: Date }) =>
  insert(db =>
    Effect.gen(function* () {
      yield* db.insert(agents).values({
        id: `${input.id}-agent`,
        name: 'runner',
        hostId: `${id}-host`,
        mode: 'autonomous',
        publicKey: '{}',
        metadata: encodeJsonStringSync({ workspaceId, runnerId: input.id }),
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runners).values({
        id: input.id,
        workspaceId,
        agentIdentityId: `${input.id}-agent`,
        ...(input.owner === undefined
          ? { scopeKind: 'workspace', teamAccessMode: 'all' }
          : { scopeKind: 'personal', ownerUserId: input.owner, teamAccessMode: 'all' }),
        name: input.id,
        status: 'active',
        capabilitiesJson: {
          harnesses: ['claude'],
          harnessUnavailable: [{ harness: 'codex', missing: ['Codex is not logged in: run `codex login`'] }],
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: []
        },
        lastHeartbeatAt: input.heartbeat,
        createdAt: now,
        updatedAt: now
      })
    })
  )

const setup = (userId = ada) => as(userId).getWorkspaceSetup(workspaceId)

const empty: WorkspaceSetup = {
  forgeConnected: false,
  firstRepoBinding: null,
  verificationsApproved: false,
  machine: { ready: false, harnesses: [], missing: [] },
  secondMember: false,
  taskRun: false,
  onboardingSeenAt: null,
  oneClickConnect: { github: false, gitlab: false }
}

contract('Workspace setup state on real PostgreSQL', () => {
  it.effect('reads each step as done once its rows exist', () =>
    Effect.gen(function* () {
      yield* insert(db =>
        Effect.gen(function* () {
          yield* db.insert(organizations).values({ id: workspaceId, name: 'Setup', slug: workspaceId, createdAt: now })

          for (const person of [ada, bob, outsider])
            yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.test` })
          yield* db
            .insert(members)
            .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, role: 'owner', createdAt: now })
          yield* db.insert(agentHosts).values({ id: `${id}-host`, createdAt: now, updatedAt: now })
        })
      )

      expect(yield* setup()).toEqual(empty)

      yield* insert(db =>
        db.insert(integrations).values({
          id: `${id}-degraded`,
          workspaceId,
          provider: 'github',
          connectionKey: 'degraded',
          settingsJson: { host: 'github.com', authKind: 'github_app', appId: '1', installationId: '1' },
          connectedAt: now,
          createdAt: now,
          updatedAt: now
        })
      )

      expect((yield* setup()).forgeConnected).toBe(false)

      const credentials = yield* inApp(
        Effect.flatMap(CredentialEncryptionService, encryption => encryption.encryptJson({ privateKey: 'key' }))
      )

      yield* insert(db =>
        db.insert(integrations).values({
          id: `${id}-github`,
          workspaceId,
          provider: 'github',
          encryptedCredentialsJson: credentials,
          settingsJson: {
            host: 'github.com',
            authKind: 'github_app',
            appId: '1',
            installationId: '2',
            scopes: ['contents:read']
          },
          connectedAt: now,
          createdAt: now,
          updatedAt: now
        })
      )

      expect(yield* setup()).toEqual({ ...empty, forgeConnected: true })

      yield* insert(db =>
        Effect.gen(function* () {
          yield* db.insert(teams).values({ id: teamId, organizationId: workspaceId, name: 'Platform', createdAt: now })
          yield* db.insert(repoBindings).values({
            id: `${id}-repo`,
            workspaceId,
            teamId,
            provider: 'github',
            host: 'github.com',
            owner: 'acme',
            name: 'platform',
            defaultTargetBranch: 'master',
            createdAt: now,
            updatedAt: now
          })
        })
      )

      const bound = {
        ...empty,
        forgeConnected: true,
        firstRepoBinding: { id: `${id}-repo`, owner: 'acme', name: 'platform' }
      }

      expect(yield* setup()).toEqual(bound)

      yield* insert(db =>
        db.insert(approvedVerifications).values({
          id: `${id}-check`,
          workspaceId,
          teamId,
          repoBindingId: `${id}-repo`,
          name: 'test',
          command: 'bun run test',
          approvedByUserId: ada,
          createdAt: now
        })
      )

      const approved = { ...bound, verificationsApproved: true }

      expect(yield* setup()).toEqual(approved)

      yield* runner({ id: `${id}-shared`, heartbeat: now })
      yield* runner({ id: `${id}-stale`, owner: ada, heartbeat: toDate(now.getTime() - 60 * 60 * 1000) })

      expect((yield* setup()).machine).toEqual({ ready: false, harnesses: [], missing: [] })

      yield* runner({ id: `${id}-laptop`, owner: ada, heartbeat: now })

      const ready = {
        ...approved,
        machine: { ready: true, harnesses: ['claude'], missing: ['Codex is not logged in: run `codex login`'] }
      }

      expect(yield* setup()).toEqual(ready)

      yield* insert(db =>
        db.insert(invitations).values({
          id: `${id}-invite`,
          organizationId: workspaceId,
          email: 'bob@example.test',
          role: 'member',
          status: 'pending',
          expiresAt: toDate(now.getTime() + 60 * 60 * 1000),
          inviterId: ada
        })
      )

      expect(yield* setup()).toEqual(ready)

      yield* insert(db =>
        db
          .insert(members)
          .values({ id: `${bob}-member`, organizationId: workspaceId, userId: bob, role: 'member', createdAt: now })
      )

      const joined = { ...ready, secondMember: true }

      expect(yield* setup()).toEqual(joined)

      const team = yield* as(ada).createTeam(workspaceId, { name: 'Setup', key: 'SET' })
      const task = yield* as(ada).createTeamTask(workspaceId, { teamId: team.id, title: 'Add a health check' })

      const run = (runId: string, requestedByUserId: string, taskId?: string) =>
        insert(db =>
          db.insert(runs).values({
            id: runId,
            workspaceId,
            ...(taskId === undefined ? undefined : { taskId }),
            loopId: 'build',
            // SAFETY: setup reads only who requested the Run.
            triggerJson: { event: 'manual.requested', metadata: { requestedByUserId } } as never,
            // SAFETY: nothing here reads the Run's state.
            stateJson: {} as never,
            resourceVersion: 1,
            claimable: false
          })
        )

      yield* run(`${id}-research`, ada)
      yield* run(`${id}-bobs-run`, bob, task.id)

      expect(yield* setup()).toEqual(joined)

      yield* run(`${id}-handoff`, ada, task.id)

      expect(yield* setup()).toEqual({ ...joined, taskRun: true })
      expect((yield* setup(bob)).taskRun).toBe(true)
    })
  )

  it.effect('counts a ForgeConnection to any forge, not only GitHub and GitLab', () =>
    Effect.gen(function* () {
      const credentials = yield* inApp(
        Effect.flatMap(CredentialEncryptionService, encryption => encryption.encryptJson({ accessToken: 'token' }))
      )

      yield* insert(db =>
        Effect.gen(function* () {
          yield* db
            .insert(organizations)
            .values({ id: otherWorkspaceId, name: 'Other', slug: otherWorkspaceId, createdAt: now })
          yield* db.insert(members).values({
            id: `${ada}-other-member`,
            organizationId: otherWorkspaceId,
            userId: ada,
            role: 'owner',
            createdAt: now
          })
          yield* db.insert(integrations).values({
            id: `${id}-forgejo`,
            workspaceId: otherWorkspaceId,
            provider: 'forgejo',
            encryptedCredentialsJson: credentials,
            settingsJson: {
              host: 'codeberg.org',
              baseUrl: 'https://codeberg.org',
              authKind: 'access_token',
              capabilities: ['repository_read']
            },
            connectedAt: now,
            createdAt: now,
            updatedAt: now
          })
        })
      )

      expect((yield* as(ada).getWorkspaceSetup(otherWorkspaceId)).forgeConnected).toBe(true)
    })
  )

  it.effect('sets onboarding seen on the first sign-in into a Workspace, for that membership only', () =>
    Effect.gen(function* () {
      expect((yield* setup()).onboardingSeenAt).toBeNull()

      const first = yield* as(ada).markOnboardingSeen(workspaceId)

      expect(first.onboardingSeenAt).toEqual(expect.any(String))
      expect((yield* setup()).onboardingSeenAt).toBe(first.onboardingSeenAt)
      expect((yield* as(ada).markOnboardingSeen(workspaceId)).onboardingSeenAt).toBe(first.onboardingSeenAt)
      expect((yield* as(ada).getWorkspaceSetup(otherWorkspaceId)).onboardingSeenAt).toBeNull()
      expect((yield* setup(bob)).onboardingSeenAt).toBeNull()
      expect(yield* Effect.flip(as(outsider).markOnboardingSeen(workspaceId))).toMatchObject({ status: 403 })
    })
  )

  it.effect('refuses a Workspace the caller is not a member of', () =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(setup(outsider))

      expect(refused).toMatchObject({ status: 403 })
    })
  )

  it.effect(
    "installs only the default of the release's official Kits on a new Workspace without npm, and it uninstalls",
    () =>
      Effect.gen(function* () {
        const creator = `${id}-creator`
        const release = '9.8.7'
        const names = [defaultKitName, `@${id.toLowerCase()}/other-official`]

        const official = names.map(name => {
          const archive = new TextEncoder().encode(
            encodeJsonStringSync({ setup: {}, files: { 'instructions.md': { utf8: name } } })
          )

          const setup = digestSha256(archive, 'hex')
          const bundle = new TextEncoder().encode(`export default '${name}'`)

          return {
            name,
            version: release,
            bundle,
            digest: digestSha256(bundle, 'hex'),
            declarations: {
              loops: [],
              agents: {},
              carried: [{ name, version: release, setup, loops: [], agents: [] }]
            },
            protocolVersion: 1,
            provenance: { clean: true },
            setupArchives: [{ digest: setup, archive }]
          }
        })

        yield* insert(db => db.insert(users).values({ id: creator, name: creator, email: `${creator}@example.test` }))
        yield* inApp(Effect.flatMap(KitStore, store => store.storeShippedKits(official)))

        const workspace = yield* as(creator).createWorkspace({ name: `${id} official` })
        const installs = () => inApp(Effect.flatMap(KitStore, store => store.installs({ workspaceId: workspace.id })))

        expect(
          (yield* installs()).map(({ name, version, pinnedVersion, actsFor }) => ({
            name,
            version,
            pinnedVersion,
            actsFor
          }))
        ).toEqual([{ name: defaultKitName, version: release, pinnedVersion: undefined, actsFor: creator }])

        yield* inApp(
          Effect.flatMap(KitStore, store =>
            store.remove({
              workspaceId: workspace.id,
              name: defaultKitName,
              actor: { actorType: 'human', actorId: creator, userId: creator, workspaceRole: 'owner' }
            })
          )
        )

        expect(yield* installs()).toEqual([])

        yield* insert(db =>
          Effect.gen(function* () {
            yield* db.delete(shippedKits).where(inArray(shippedKits.name, names))
            yield* db.delete(organizations).where(eq(organizations.id, workspace.id))
          })
        )
      })
  )
})
