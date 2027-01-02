import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, ProgramRunStore } from '@kitman/application'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { createId, PersonalDevelopmentProfileName, type ProjectedRunner, type RunnerCapabilities } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  organizations,
  personalAgentIdentityDefaults,
  teams,
  runnerReplicas,
  runners
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { RunnerHeaders, RunnerRpcError, RunnerRpcProtocolVersion, RunnerRpcs } from '@kitman/live/rpc/runner'
import { createAgentAuthBearerToken } from '@kitman/mcp/agent-auth'
import { and, eq } from 'drizzle-orm'
import * as Clock from 'effect/Clock'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { RpcClient, RpcTest } from 'effect/rpc'
import { tmpdir } from 'node:os'
import { createApp } from '../app'
import { HeldWorkProtocols } from './client-protocol'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'
import { runnerRpcLayer } from '../live/runner-rpc'
import { DataLifecycleService } from '../services/data-lifecycle.service'
import type { RunnerService } from '../services/runner.service'
import type { ActorContext } from './actor-context'
import type { AgentBindings } from './agent-actor'
import { BetterAuthService } from './auth'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `agent-authority-${process.pid}-${wallClockMillis()}-${createId()}`

const apiUrl = 'http://localhost:3000'

const capabilities: RunnerCapabilities = {
  harnesses: [],
  configWriters: [],
  sandboxBackends: ['host'],
  deliveryTools: [],
  bun: { available: true },
  secretProviderTypes: [],
  resourceLimits: { ioConcurrency: 1, computeConcurrency: 1, maxRunSeconds: 3_600 }
}

const runtime = ManagedRuntime.make(
  Layer.mergeAll(AppLayer, AppConfigLive, BunServices.layer).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: apiUrl,
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const { auth } = yield* BetterAuthService
          // One older client protocol whose held work this app reads, as a release that raised it may declare.
          const context = Context.add(yield* Effect.context<never>(), HeldWorkProtocols, [RunnerRpcProtocolVersion - 1])

          return yield* createApp({ context, config: yield* AppConfig, auth })
        })
      )
    )
  )
)

/** The client protocol a Runner sends on every call. */
const protocol = { [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion) }

const request = (
  path: string,
  init: { readonly method?: 'DELETE'; readonly headers: { readonly [name: string]: string }; readonly body?: JsonValue }
) =>
  Effect.flatMap(started, api =>
    Effect.promise(() =>
      api.handle(
        new Request(new URL(path, apiUrl), {
          method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
          headers: { 'content-type': 'application/json', ...protocol, ...init.headers },
          ...(init.body === undefined ? undefined : { body: encodeJsonStringSync(init.body) })
        })
      )
    )
  )

const runnerRpc = Effect.gen(function* () {
  const services = yield* inApp(Effect.context<AgentBindings | BetterAuthService | RunnerService>())
  const { layer } = yield* runnerRpcLayer.pipe(Effect.provideContext(services))

  return yield* RpcTest.makeClient(RunnerRpcs).pipe(Effect.provide(layer))
})

const exportJwk = (key: CryptoKey) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.exportKey('jwk', key)),
    ({ kty = '', crv = '', x = '', d }): JsonObject => ({ kty, crv, x, ...(d === undefined ? undefined : { d }) })
  )

/** An Ed25519 key pair as the Agent Auth plugin stores a public key and a client signs with the private one. */
const keyPair = Effect.gen(function* () {
  // SAFETY: Ed25519 generateKey always returns a key pair.
  const pair = (yield* Effect.promise(() =>
    crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
  )) as CryptoKeyPair

  return { privateKeyJwk: yield* exportJwk(pair.privateKey), publicKeyJwk: yield* exportJwk(pair.publicKey) }
})

type Credential = {
  readonly agentId: string
  readonly hostId: string
  readonly privateKeyJwk: JsonObject
  readonly publicKeyJwk: JsonObject
}

const bearer = (credential: Credential) =>
  createAgentAuthBearerToken({ credential, audience: apiUrl, capabilities: ['kitman_api'] }).pipe(
    Effect.provide(BunServices.layer),
    Effect.map(token => `Bearer ${token}`)
  )

/** The clock of a machine running `offsetMillis` ahead of the API's. */
const clockAhead = (offsetMillis: number) =>
  Effect.map(Clock.Clock, (clock): Clock.Clock => ({
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + offsetMillis,
    currentTimeMillis: Effect.sync(() => clock.currentTimeMillisUnsafe() + offsetMillis),
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe() + BigInt(offsetMillis) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => clock.currentTimeNanosUnsafe() + BigInt(offsetMillis) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    sleep: duration => clock.sleep(duration)
  }))

/** A person who signs up on their own, as anyone can, and their session cookie. */
const signUp = (name: string) =>
  inApp(
    Effect.gen(function* () {
      const { auth } = yield* BetterAuthService

      const signedUp = yield* Effect.promise(() =>
        auth.api.signUpEmail({
          body: { email: `${name}-${createId()}@example.test`, password: 'correct-horse-battery', name },
          returnHeaders: true
        })
      )

      const cookie = signedUp.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ')

      return { userId: signedUp.response.user.id, cookie }
    })
  )

/** A host and an autonomous agent with the rows the plugin's own routes leave, and the agent's signing key. */
const registerAgent = (userId: string, metadata: JsonObject) =>
  Effect.gen(function* () {
    const keys = yield* keyPair
    const hostId = createId()
    const agentId = createId()
    const now = toDate(wallClockMillis())
    const publicKey = encodeJsonStringSync(keys.publicKeyJwk)

    yield* inApp(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        yield* db.insert(agentHosts).values({
          id: hostId,
          name: 'host',
          userId,
          publicKey,
          status: 'active',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(agents).values({
          id: agentId,
          name: 'agent',
          userId,
          hostId,
          status: 'active',
          mode: 'autonomous',
          publicKey,
          metadata: encodeJsonStringSync(metadata),
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        })
      })
    )

    return { agentId, hostId, ...keys } satisfies Credential
  })

/** A Workspace with a Team, its owner, and a shared Runner with one replica. */
const seedWorkspace = (options: { readonly provisioned: boolean }) =>
  Effect.gen(function* () {
    const workspaceId = `${id}-workspace-${createId()}`
    const teamId = `${workspaceId}-team`
    const runnerId = `${workspaceId}-runner`
    const replicaId = `${runnerId}-replica`
    const now = toDate(wallClockMillis())
    const owner = yield* signUp('owner')
    // The metadata Kitman wrote before ADR-0068; nothing reads it now.
    const identity = yield* registerAgent(owner.userId, { workspaceId, runnerId })

    yield* inApp(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
        yield* db.insert(members).values({
          id: createId(),
          organizationId: workspaceId,
          userId: owner.userId,
          role: 'owner',
          createdAt: now
        })
        yield* db.insert(teams).values({
          id: `${workspaceId}-team`,
          organizationId: workspaceId,
          name: 'Team',
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runners).values({
          id: runnerId,
          workspaceId,
          agentIdentityId: identity.agentId,
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          name: 'Shared runner',
          status: 'active',
          capabilitiesJson: capabilities,
          lastHeartbeatAt: now,
          ...(options.provisioned ? { credentialProvisionedAt: now } : undefined),
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(runnerReplicas).values({
          id: replicaId,
          workspaceId,
          runnerId,
          name: 'replica',
          status: 'active',
          healthStatus: 'healthy',
          drainState: 'accepting',
          capacityJson: {},
          lastHeartbeatAt: now,
          createdAt: now,
          updatedAt: now
        })
      })
    )

    return { workspaceId, teamId, runnerId, replicaId, owner, identity }
  })

type Workspace = Effect.Success<ReturnType<typeof seedWorkspace>>

const claim = (workspace: Workspace, credential: Credential) =>
  Effect.gen(function* () {
    const rpc = yield* runnerRpc

    return yield* RpcClient.withHeaders(
      rpc.Claim({
        runnerReplicaId: workspace.replicaId,
        capacitySlot: 'slot-1',
        pool: 'io',
        idempotencyKey: createId()
      }),
      { authorization: yield* bearer(credential), [RunnerHeaders.runnerId]: workspace.runnerId, ...protocol }
    )
  })

const json = <A>(response: Response) =>
  // SAFETY: each caller names the shape its route's response schema declares.
  Effect.promise(() => response.json() as Promise<A>)

const ownerOf = (workspace: Workspace) =>
  ({ actorType: 'human', actorId: workspace.owner.userId, userId: workspace.owner.userId }) satisfies ActorContext

/** Provisions the Runner's credential with a fresh key, as the identity the Runner then names. */
const provision = (workspace: Workspace, runnerId: string) =>
  Effect.gen(function* () {
    const keys = yield* keyPair

    const provisioned = yield* request(`/v1/runners/${runnerId}/credential`, {
      headers: { origin: apiUrl, cookie: workspace.owner.cookie },
      body: { publicKey: keys.publicKeyJwk }
    })

    expect(provisioned.status).toBe(200)

    const runner = yield* json<{ readonly agentIdentityId: string; readonly credentialHostId: string }>(provisioned)

    return { agentId: runner.agentIdentityId, hostId: runner.credentialHostId, ...keys } satisfies Credential
  })

const pairRunner = (workspace: Workspace, body: JsonObject) =>
  Effect.gen(function* () {
    const registered = yield* request(`/v1/workspaces/${workspace.workspaceId}/runners`, {
      headers: { origin: apiUrl, cookie: workspace.owner.cookie },
      body
    })

    expect(registered.status).toBe(200)

    const { runner } = yield* json<{ readonly runner: { readonly id: string } }>(registered)

    return { runnerId: runner.id, credential: yield* provision(workspace, runner.id) }
  })

/** `ok`, or the code the API refused the request with. */
const outcome = (response: Response) =>
  response.ok
    ? Effect.succeed('ok')
    : Effect.map(json<{ readonly error: { readonly code: string } }>(response), body => body.error.code)

const heartbeat = (credential: Credential, runnerId: string) =>
  Effect.flatMap(bearer(credential), authorization =>
    request(`/v1/runners/${runnerId}/heartbeat`, {
      headers: { authorization, [RunnerHeaders.runnerId]: runnerId },
      body: {}
    })
  ).pipe(Effect.flatMap(outcome))

/** A heartbeat signed on a machine whose clock runs `offsetMillis` ahead of the API's. */
const heartbeatAhead = (credential: Credential, runnerId: string, offsetMillis: number) =>
  Effect.flatMap(clockAhead(offsetMillis), clock =>
    heartbeat(credential, runnerId).pipe(Effect.provideService(Clock.Clock, clock))
  )

const offboard = (workspace: Workspace, runnerId: string) =>
  inApp(
    Effect.gen(function* () {
      const lifecycle = yield* DataLifecycleService

      const requested = yield* lifecycle.request(ownerOf(workspace), {
        subjectKind: 'runner',
        subjectId: runnerId,
        workspaceId: workspace.workspaceId,
        requestedDisposition: 'retain',
        policyDigest: 'a'.repeat(64),
        reasonClass: 'runner-offboarding',
        idempotencyKey: createId()
      })

      yield* lifecycle.transition(ownerOf(workspace), {
        caseId: requested.id,
        toState: 'draining',
        reasonClass: 'runner-offboarding',
        expectedResourceVersion: requested.resourceVersion,
        idempotencyKey: createId()
      })
    })
  )

/** The Runner as its owner sees it on the Runners page. */
const shownRunner = (workspace: Workspace, runnerId: string) =>
  Effect.gen(function* () {
    const listed = yield* request(`/v1/workspaces/${workspace.workspaceId}/runners`, {
      headers: { origin: apiUrl, cookie: workspace.owner.cookie }
    })

    const { items } = yield* json<{ readonly items: readonly ProjectedRunner[] }>(listed)

    return items.find(runner => runner.id === runnerId)
  })

beforeAll(() => Effect.runPromise(Effect.asVoid(started)))

contract('Each Runner signs in as its own identity', () => {
  it.live(
    "one person's two personal Runners each hold only their own key, and offboarding one leaves the other working",
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })
        const laptop = yield* pairRunner(workspace, { name: 'Laptop' })
        const desktop = yield* pairRunner(workspace, { name: 'Desktop' })

        expect(yield* heartbeat(laptop.credential, laptop.runnerId)).toBe('ok')
        expect(yield* heartbeat(desktop.credential, desktop.runnerId)).toBe('ok')
        expect(yield* heartbeat(laptop.credential, desktop.runnerId)).toBe('forbidden')

        yield* offboard(workspace, laptop.runnerId)

        expect(yield* heartbeat(laptop.credential, laptop.runnerId)).toBe('agent_revoked')
        expect(yield* heartbeat(desktop.credential, desktop.runnerId)).toBe('ok')
      }),
    60_000
  )

  it.live(
    'a person whose personal identity default is disabled still registers a personal Runner',
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })
        const disabled = yield* registerAgent(workspace.owner.userId, {})
        const now = toDate(wallClockMillis())

        yield* inApp(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.update(agents).set({ status: 'disabled' }).where(eq(agents.id, disabled.agentId))
            yield* db.insert(personalAgentIdentityDefaults).values({
              id: createId(),
              workspaceId: workspace.workspaceId,
              userId: workspace.owner.userId,
              purpose: PersonalDevelopmentProfileName,
              agentIdentityId: disabled.agentId,
              createdAt: now,
              updatedAt: now
            })
          })
        )

        const laptop = yield* pairRunner(workspace, { name: 'Laptop' })

        expect(yield* heartbeat(laptop.credential, laptop.runnerId)).toBe('ok')
      }),
    60_000
  )

  it.live(
    'provisioning a provisioned Runner with a new key moves the Runner to that key',
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })
        const laptop = yield* pairRunner(workspace, { name: 'Laptop' })
        const rekeyed = yield* provision(workspace, laptop.runnerId)

        expect(yield* heartbeat(laptop.credential, laptop.runnerId)).toBe('agent_revoked')
        expect(yield* heartbeat(rekeyed, laptop.runnerId)).toBe('ok')
        expect((yield* shownRunner(workspace, laptop.runnerId))?.state.kind).toBe('online')
      }),
    60_000
  )

  it.live(
    'a refused credential of a Runner that still exists opens credential_refused on that Runner',
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })
        const laptop = yield* pairRunner(workspace, { name: 'Laptop' })

        yield* offboard(workspace, laptop.runnerId)

        expect(yield* heartbeat(laptop.credential, laptop.runnerId)).toBe('agent_revoked')
        expect((yield* shownRunner(workspace, laptop.runnerId))?.state).toMatchObject({
          kind: 'needs_attention',
          problems: [{ code: 'credential_refused' }]
        })
      }),
    60_000
  )

  it.live(
    'a Runner on an outdated client protocol needs attention as update_required until it heartbeats on the current one',
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })
        const laptop = yield* pairRunner(workspace, { name: 'Laptop' })
        const older = String(RunnerRpcProtocolVersion - 1)

        const heartbeatOn = (sent: string, body: JsonValue) =>
          Effect.flatMap(bearer(laptop.credential), authorization =>
            request(`/v1/runners/${laptop.runnerId}/heartbeat`, {
              headers: {
                authorization,
                [RunnerHeaders.runnerId]: laptop.runnerId,
                [RunnerHeaders.protocolVersion]: sent
              },
              body
            })
          ).pipe(Effect.flatMap(outcome))

        const updateRequired = (online: boolean) => ({
          kind: 'needs_attention',
          online,
          problems: [
            expect.objectContaining({
              code: 'update_required',
              message: expect.stringContaining(`client protocol ${RunnerRpcProtocolVersion - 2}`)
            })
          ]
        })

        expect(yield* heartbeatOn(String(RunnerRpcProtocolVersion - 2), {})).toBe('client_protocol_outdated')
        expect((yield* shownRunner(workspace, laptop.runnerId))?.state).toEqual(updateRequired(false))

        // Kitman takes the heartbeats that keep the leases of the work it holds live, and they leave the Problem open.
        expect(yield* heartbeatOn(older, { problems: [] })).toBe('ok')
        expect(yield* heartbeatOn(older, { problems: [] })).toBe('ok')
        expect((yield* shownRunner(workspace, laptop.runnerId))?.state).toEqual(updateRequired(true))

        expect(yield* heartbeatOn(String(RunnerRpcProtocolVersion), { problems: [] })).toBe('ok')
        expect((yield* shownRunner(workspace, laptop.runnerId))?.state.kind).toBe('online')
      }),
    60_000
  )

  it.live(
    "Kitman's update_required for an outdated client protocol replaces the one a container Runner reported for a newer release",
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })
        const laptop = yield* pairRunner(workspace, { name: 'Laptop' })

        const heartbeatOn = (sent: string, body: JsonValue) =>
          Effect.flatMap(bearer(laptop.credential), authorization =>
            request(`/v1/runners/${laptop.runnerId}/heartbeat`, {
              headers: {
                authorization,
                [RunnerHeaders.runnerId]: laptop.runnerId,
                [RunnerHeaders.protocolVersion]: sent
              },
              body
            })
          ).pipe(Effect.flatMap(outcome))

        const offered = {
          code: 'update_required',
          message: 'This Runner cannot update itself here, and its control plane serves kitman v1.3.0.',
          fix: 'Run it from an image with kitman v1.3.0, then start it again.'
        }

        expect(yield* heartbeatOn(String(RunnerRpcProtocolVersion), { problems: [offered] })).toBe('ok')
        const offeredSince = (yield* shownRunner(workspace, laptop.runnerId))?.projectedStatus

        expect(offeredSince).toMatchObject({ kind: 'needs-attention', since: expect.any(String) })
        yield* Effect.sleep(5)

        expect(yield* heartbeatOn(String(RunnerRpcProtocolVersion - 2), {})).toBe('client_protocol_outdated')

        const refused = {
          kind: 'needs_attention',
          online: true,
          problems: [
            expect.objectContaining({
              code: 'update_required',
              message: expect.stringContaining(`client protocol ${RunnerRpcProtocolVersion - 2}`)
            })
          ]
        }

        const refusedRunner = yield* shownRunner(workspace, laptop.runnerId)

        expect(refusedRunner?.state).toEqual(refused)
        expect(refusedRunner?.projectedStatus.since).toBe(offeredSince?.since)

        expect(yield* heartbeatOn(String(RunnerRpcProtocolVersion - 1), { problems: [offered] })).toBe('ok')
        expect((yield* shownRunner(workspace, laptop.runnerId))?.state).toEqual(refused)
      }),
    60_000
  )

  it.live(
    'a Runner whose clock runs up to 30 s ahead of the API still signs in, as one does at boot before time sync',
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })
        const desktop = yield* pairRunner(workspace, { name: 'Desktop' })

        expect(yield* heartbeatAhead(desktop.credential, desktop.runnerId, 1_000)).toBe('ok')
        expect(yield* heartbeatAhead(desktop.credential, desktop.runnerId, 5_000)).toBe('ok')
        expect(yield* heartbeatAhead(desktop.credential, desktop.runnerId, 29_000)).toBe('ok')
        expect((yield* shownRunner(workspace, desktop.runnerId))?.state.kind).toBe('online')
      }),
    60_000
  )

  it.live(
    "a token refused only because the Runner's clock runs ahead names the clock, not the credential",
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })
        const desktop = yield* pairRunner(workspace, { name: 'Desktop' })

        expect(yield* heartbeatAhead(desktop.credential, desktop.runnerId, 120_000)).not.toBe('ok')

        const state = (yield* shownRunner(workspace, desktop.runnerId))?.state
        const problems = state?.kind === 'needs_attention' ? state.problems : []

        expect(problems.map(problem => problem.code)).not.toContain('credential_refused')
        expect(problems).toEqual([
          expect.objectContaining({ code: expect.stringMatching(/clock/), fix: expect.stringMatching(/time/i) })
        ])
      }),
    60_000
  )

  it.live(
    "a token naming a Runner's identity but signed by another key changes nothing on that Runner",
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })
        const laptop = yield* pairRunner(workspace, { name: 'Laptop' })
        const forger = yield* keyPair

        expect(yield* heartbeat({ ...laptop.credential, ...forger }, laptop.runnerId)).not.toBe('ok')
        expect((yield* shownRunner(workspace, laptop.runnerId))?.state.kind).not.toBe('needs_attention')
      }),
    60_000
  )

  it.live(
    'removing a Runner revokes its identity, so its key reaches nothing',
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })
        const laptop = yield* pairRunner(workspace, { name: 'Laptop' })

        const teamList = Effect.flatMap(bearer(laptop.credential), authorization =>
          request(`/v1/workspaces/${workspace.workspaceId}/teams`, { headers: { authorization } })
        ).pipe(Effect.flatMap(outcome))

        expect(yield* teamList).toBe('ok')

        const removed = yield* request(`/v1/runners/${laptop.runnerId}`, {
          method: 'DELETE',
          headers: { origin: apiUrl, cookie: workspace.owner.cookie }
        })

        expect(removed.status).toBe(200)
        expect(yield* teamList).toBe('agent_revoked')
      }),
    60_000
  )

  it.live(
    'a Workspace admin registers a shared Runner on an identity of its own',
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })

        const shared = yield* pairRunner(workspace, {
          name: 'Build box',
          ownership: { kind: 'workspace', teamAccess: 'all' }
        })

        expect(shared.credential.agentId).not.toBe(workspace.identity.agentId)
        expect(yield* heartbeat(shared.credential, shared.runnerId)).toBe('ok')
      }),
    60_000
  )
})

contract('Agent authority from Kitman rows', () => {
  afterAll(() => runtime.dispose())

  it.live(
    "an outsider's agent whose metadata names another Workspace reaches nothing there",
    () =>
      Effect.gen(function* () {
        const victim = yield* seedWorkspace({ provisioned: true })

        const outsider = yield* registerAgent((yield* signUp('outsider')).userId, {
          workspaceId: victim.workspaceId,
          workspaceRole: 'owner',
          runnerId: victim.runnerId
        })

        const teamList = yield* request(`/v1/workspaces/${victim.workspaceId}/teams`, {
          headers: { authorization: yield* bearer(outsider) }
        })

        expect(teamList.status).toBe(403)

        const refused = yield* Effect.flip(claim(victim, outsider))

        expect(refused).toBeInstanceOf(RunnerRpcError)
        expect(refused.status).toBe(403)
      }).pipe(Effect.scoped),
    60_000
  )

  it.live(
    'a shared Runner whose identity Kitman provisioned claims work',
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })

        const admitted = yield* inApp(
          Effect.gen(function* () {
            yield* deployedLoop({
              workspaceId: workspace.workspaceId,
              digest: digestSha256(`${workspace.workspaceId}:loop`, 'hex'),
              loopSlug: 'authority',
              manifest: { id: 'authority', capabilities: [], checkout: 'none' },
              bundle: 'fixture'
            })

            return yield* (yield* ProgramRunStore).admit({
              workspaceId: workspace.workspaceId,
              teamId: workspace.teamId,
              loop: 'authority',
              input: {},
              actor: { actorType: 'human', actorId: workspace.owner.userId },
              requestedByUserId: workspace.owner.userId
            })
          })
        )

        const claimed = yield* claim(workspace, workspace.identity)

        expect(claimed.workUnit).toMatchObject({ kind: 'orchestration', runId: admitted.id })
      }).pipe(Effect.scoped),
    60_000
  )

  it.live(
    "an unprovisioned Runner's identity has no Runner authority",
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: false })

        const refused = yield* Effect.flip(claim(workspace, workspace.identity))

        expect(refused.status).toBe(403)
      }).pipe(Effect.scoped),
    60_000
  )

  it.live(
    "a member's personal agent and Runner work with no new step, and stop when the member leaves",
    () =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace({ provisioned: true })
        const asOwner = { origin: apiUrl, cookie: workspace.owner.cookie }

        const registered = yield* request(`/v1/workspaces/${workspace.workspaceId}/runners`, {
          headers: asOwner,
          body: { name: 'Laptop' }
        })

        expect(registered.status).toBe(200)

        const { runner, agentCredential } = yield* json<{
          readonly runner: { readonly id: string }
          readonly agentCredential: { readonly agentIdentityId: string; readonly hostId: string }
        }>(registered)

        const keys = yield* keyPair

        const provisioned = yield* request(`/v1/runners/${runner.id}/credential`, {
          headers: asOwner,
          body: { publicKey: keys.publicKeyJwk }
        })

        expect(provisioned.status).toBe(200)

        const personal = { agentId: agentCredential.agentIdentityId, hostId: agentCredential.hostId, ...keys }
        const teamList = `/v1/workspaces/${workspace.workspaceId}/teams`

        expect((yield* request(teamList, { headers: { authorization: yield* bearer(personal) } })).status).toBe(200)

        const heartbeat = (headers: { readonly [name: string]: string }) =>
          Effect.flatMap(bearer(personal), authorization =>
            request(`/v1/runners/${runner.id}/heartbeat`, {
              headers: { authorization, ...headers },
              body: {}
            })
          )

        expect((yield* heartbeat({})).status).toBe(200)
        expect((yield* heartbeat({ [RunnerHeaders.runnerId]: runner.id })).status).toBe(200)
        expect((yield* heartbeat({ [RunnerHeaders.runnerId]: workspace.runnerId })).status).toBe(403)

        yield* inApp(
          Effect.gen(function* () {
            yield* (yield* KitmanDb)
              .delete(members)
              .where(and(eq(members.organizationId, workspace.workspaceId), eq(members.userId, workspace.owner.userId)))
          })
        )

        expect((yield* request(teamList, { headers: { authorization: yield* bearer(personal) } })).status).toBe(403)
      }),
    60_000
  )
})
