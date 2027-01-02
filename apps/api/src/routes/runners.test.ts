import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, toIso } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  buildRunnerFlightDeck,
  type AgentEnvironment,
  type ProjectedRunner,
  type Runner,
  type RunnerCapabilities,
  type ControlCommandList
} from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { RunnerHeaders, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import { AgentBindings } from '../auth/agent-actor'
import { createApp } from '../app'
import type { ActorContext } from '../auth/actor-context'
import type { AppConfigValue } from '../infra/config'
import { RunnerService, type RunnerServiceValue } from '../services/runner.service'
import { LiveEventService } from '../services/live-event.service'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const capabilities = (overrides: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
  harnesses: ['opencode'],
  configWriters: ['opencode'],
  sandboxBackends: [],
  deliveryTools: [{ kind: 'gh', available: true, providerHosts: ['github.com'], authenticated: true }],
  bun: { available: true, version: '1.2.0' },
  secretProviderTypes: ['env', 'file'],
  ...overrides
})

const runner = (overrides: Partial<Runner> = {}): Runner => ({
  id: 'runner-1',
  workspaceId: 'ws_1',
  agentIdentityId: 'agent-1',
  ownership: { kind: 'workspace', teamAccess: 'all' },
  teamGrantIds: [],
  credentialHostId: 'host-1',
  name: 'Hermes Lab',
  status: 'active',
  state: { kind: 'online' },
  credentialStatus: 'active',
  capabilities: capabilities(),
  labels: ['linux'],
  container: false,
  automaticUpdates: true,
  lastHeartbeatAt: toIso(0),
  createdByUserId: 'user-1',
  createdAt: toIso(0),
  updatedAt: toIso(0),
  ...overrides
})

const projectedRunner = (overrides: Partial<Runner> = {}): ProjectedRunner => ({
  ...runner(overrides),
  projectedStatus: {
    entity: 'runner',
    kind: 'online',
    role: 'success',
    word: 'Online',
    since: null,
    facts: { openProblems: 0 }
  }
})

function environment(): AgentEnvironment {
  return {
    harness: 'opencode',
    skills: [],
    plugins: [],
    mcpServers: [],
    harnessSettings: [],
    providerAuthRefs: [],
    runnerSecretRefs: [],
    permissions: [],
    hooks: [],
    runtimeConstraints: [],
    sandboxPolicyRequirements: [],
    warnings: []
  }
}

function inputRunnerId<InputType>(input: InputType) {
  const value =
    RuntimeType.isObject(input) && input !== null
      ? Object.getOwnPropertyDescriptor(input, 'runnerId')?.value
      : undefined

  return RuntimeType.isString(value) ? value : 'unknown'
}

function humanAuth() {
  return {
    handler: () => new Response('auth'),
    api: {
      getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
      getAgentSession: () => Promise.resolve(null)
    }
  }
}

function runnerAuth() {
  return {
    handler: () => new Response('auth'),
    api: {
      getSession: () => Promise.resolve(null),
      getAgentSession: () =>
        Promise.resolve({
          agent: { id: 'agent-1', name: 'Hermes', mode: 'autonomous' }
        })
    }
  }
}

function createRunnerService(overrides: Partial<RunnerServiceValue>) {
  return RunnerService.of({
    list: () => Effect.fail(new TestFailure({ message: 'not used' })),
    summary: () => Effect.fail(new TestFailure({ message: 'not used' })),
    projectedStatuses: () => Effect.fail(new TestFailure({ message: 'not used' })),
    activity: () => Effect.fail(new TestFailure({ message: 'not used' })),
    listModels: () => Effect.fail(new TestFailure({ message: 'not used' })),
    register: () => Effect.fail(new TestFailure({ message: 'not used' })),
    heartbeat: () => Effect.fail(new TestFailure({ message: 'not used' })),
    updateCapabilities: () => Effect.fail(new TestFailure({ message: 'not used' })),
    listReplicas: () => Effect.fail(new TestFailure({ message: 'not used' })),
    registerReplica: () => Effect.fail(new TestFailure({ message: 'not used' })),
    heartbeatReplica: () => Effect.fail(new TestFailure({ message: 'not used' })),
    matchEnvironment: () => Effect.fail(new TestFailure({ message: 'not used' })),
    listControlCommands: () => Effect.fail(new TestFailure({ message: 'not used' })),
    ...overrides
  })
}

function createTestApp<R>(
  context: Context.Context<R>,
  auth: ReturnType<typeof humanAuth> | ReturnType<typeof runnerAuth> = humanAuth()
) {
  return createApp({
    context: Context.add(
      context,
      AgentBindings,
      AgentBindings.of({
        holdsRunner: () => Effect.succeed(true),
        find: () => Effect.succeed({ workspaceId: 'ws_1', runnerId: 'runner-1' })
      })
    ),
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: auth as never
  })
}

const runnerProtocol = { [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion) }

describe('Runner routes', () => {
  it.effect('routes human Workspace operator list and registration requests', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          RunnerService,
          createRunnerService({
            list: (_actor, workspaceId) => {
              calls.push(`list:${workspaceId}`)

              return Effect.succeed({ items: [projectedRunner()] })
            },
            register: (_actor, workspaceId, input) => {
              calls.push(`register:${workspaceId}:${input.name}`)

              return Effect.succeed({
                runner: runner({
                  workspaceId,
                  name: input.name,
                  agentIdentityId: 'agent-1',
                  capabilities: input.capabilities ?? capabilities()
                }),
                agentCredential: {
                  agentIdentityId: 'agent-1',
                  hostId: 'host-issued',
                  status: 'issued',
                  rotatable: true
                }
              })
            }
          })
        )
      )

      const app = yield* createTestApp(context)

      const listResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/runners'))
      )

      const registerResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/runners', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              name: 'Hermes Lab',
              labels: ['linux']
            })
          })
        )
      )

      expect([listResponse.status, registerResponse.status]).toEqual([200, 200])
      expect(calls).toEqual(['list:ws_1', 'register:ws_1:Hermes Lab'])
      yield* Effect.promise(() => expect(listResponse.json()).resolves.toEqual({ items: [projectedRunner()] }))
    })
  )

  it.effect('routes owner-scoped foreground runner discovery through the application service', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          RunnerService,
          createRunnerService({
            listForegroundCandidates: (_actor, teamId) => {
              calls.push(`foreground:${teamId}`)

              return Effect.succeed({
                items: [
                  projectedRunner({
                    ownership: { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'all' },
                    teamGrantIds: []
                  })
                ]
              })
            }
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/teams/team-1/foreground-runners'))
      )

      expect(response.status).toBe(200)
      expect(calls).toEqual(['foreground:team-1'])
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({
          items: [
            expect.objectContaining({ ownership: { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'all' } })
          ]
        })
      )
    })
  )

  it.effect('routes human Runner credential provisioning through the typed contract', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []
      const provisioned = runner()

      const context = Context.empty().pipe(
        Context.add(
          RunnerService,
          createRunnerService({
            provisionCredential: (actor, runnerId, input) => {
              calls.push({ actorType: actor.actorType, runnerId, input })

              return Effect.succeed(provisioned)
            }
          })
        )
      )

      const app = yield* createTestApp(context)
      const publicKey = { kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43) }

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/runners/runner-1/credential', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ publicKey })
          })
        )
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual(provisioned))
      expect(calls).toEqual([{ actorType: 'human', runnerId: 'runner-1', input: { publicKey } }])
    })
  )

  it.effect('routes the owner’s choice of default Harness, and refuses a Harness Runners do not look for', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []
      const chosen = runner({ preferredHarness: 'codex' })

      const context = Context.empty().pipe(
        Context.add(
          RunnerService,
          createRunnerService({
            setDefaultHarness: (actor, runnerId, input) => {
              calls.push({ actorType: actor.actorType, runnerId, input })

              return Effect.succeed(chosen)
            }
          })
        )
      )

      const app = yield* createTestApp(context)

      const choose = (harness: string | null) =>
        Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/runners/runner-1/default-harness', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync({ harness })
            })
          )
        )

      const response = yield* choose('codex')

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual(chosen))
      expect((yield* choose('opencode')).status).toBe(400)
      expect((yield* choose(null)).status).toBe(200)
      expect(calls).toEqual([
        { actorType: 'human', runnerId: 'runner-1', input: { harness: 'codex' } },
        { actorType: 'human', runnerId: 'runner-1', input: { harness: null } }
      ])
    })
  )

  it.effect('routes runner-authenticated control command observation', () =>
    Effect.gen(function* () {
      const command = {
        contractVersion: 'run.v1' as const,
        id: 'command-1',
        workspaceId: 'ws_1',
        target: { kind: 'run', id: 'run-1' },
        kind: 'refresh_context' as const,
        payload: { kind: 'refresh_context' as const, data: { stepKey: 'review' } },
        requestedBy: { actorType: 'human' as const, actorId: 'user-1' },
        idempotencyKey: 'command-1',
        status: 'accepted' as const,
        createdAt: toIso(0)
      }

      const context = Context.empty().pipe(
        Context.add(
          RunnerService,
          createRunnerService({
            listControlCommands: (_actor, runnerId, input) => {
              expect(runnerId).toBe('runner-1')
              expect(input).toEqual({ runId: 'run-1', stepKey: 'review' })

              return Effect.succeed({ items: [command] } satisfies ControlCommandList)
            }
          })
        )
      )

      const app = yield* createTestApp(context, runnerAuth())

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/runners/runner-1/control-commands', {
            method: 'POST',
            headers: { authorization: 'Bearer runner-token', 'content-type': 'application/json', ...runnerProtocol },
            body: encodeJsonStringSync({ runId: 'run-1', stepKey: 'review' })
          })
        )
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toEqual({ items: [command] }))
    })
  )

  it.effect('routes runner-authenticated heartbeat, capability update, and environment match requests', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          RunnerService,
          createRunnerService({
            heartbeat: (actor, runnerId) => {
              calls.push(`heartbeat:${runnerId}:${actor.actorType === 'agent' ? actor.runnerId : 'none'}`)

              return Effect.succeed(runner({ id: runnerId }))
            },
            updateCapabilities: (actor, runnerId, input) => {
              calls.push(`capabilities:${runnerId}:${actor.actorType === 'agent' ? actor.runnerId : 'none'}`)

              return Effect.succeed(
                runner({
                  id: runnerId,
                  // SAFETY: test double; only the members this test exercises are provided.
                  capabilities: (input as { capabilities: RunnerCapabilities }).capabilities
                })
              )
            },
            matchEnvironment: (actor, input) => {
              const runnerId = inputRunnerId(input)
              calls.push(`match:${runnerId}:${actor.actorType === 'agent' ? actor.runnerId : 'none'}`)

              return Effect.succeed({ runnerId, match: true, reasons: [], evaluatedAt: toIso(0) })
            }
          })
        )
      )

      const app = yield* createTestApp(context, runnerAuth())
      const headers = { authorization: 'Bearer runner-token', 'content-type': 'application/json', ...runnerProtocol }

      const heartbeatResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/runners/runner-1/heartbeat', {
            method: 'POST',
            headers,
            body: encodeJsonStringSync({ problems: [] })
          })
        )
      )

      const capabilitiesResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/runners/runner-1/capabilities', {
            method: 'PUT',
            headers,
            body: encodeJsonStringSync({
              capabilities: capabilities({ secretProviderTypes: ['env', 'file', 'exec'] }),
              labels: ['linux', 'secure']
            })
          })
        )
      )

      const matchResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/runners/environment-match', {
            method: 'POST',
            headers,
            body: encodeUnknownJsonStringSync({ runnerId: 'runner-1', agentEnvironment: environment() })
          })
        )
      )

      expect([heartbeatResponse.status, capabilitiesResponse.status, matchResponse.status]).toEqual([200, 200, 200])
      expect(calls).toEqual([
        'heartbeat:runner-1:runner-1',
        'capabilities:runner-1:runner-1',
        'match:runner-1:runner-1'
      ])
    })
  )

  it.effect('routes human Workspace operator Flight Deck requests', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          RunnerService,
          createRunnerService({
            getFlightDeck: (_actor, workspaceId, input) => {
              // SAFETY: test double; only the members this test exercises are provided.
              calls.push(`flight-deck:${workspaceId}:${(input as { runIds?: string[] }).runIds?.join(',') ?? 'none'}`)

              return Effect.succeed(
                buildRunnerFlightDeck({
                  runners: [projectedRunner({ workspaceId })],
                  replicas: [],
                  workUnits: [],
                  now: toDate('2026-06-01T12:00:00.000Z')
                })
              )
            }
          })
        )
      )

      const app = yield* createTestApp(context, humanAuth())

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/runners/flight-deck', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ runIds: ['run-1'], limitPerRunnerRun: 5 })
          })
        )
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({
          metrics: { runnerCount: 1, notClaimableRunnerCount: 1, unknownQuotaRunnerCount: 1 },
          runners: [
            {
              diagnostics: {
                readiness: { status: 'blocked' },
                claimability: { status: 'not_claimable' },
                trust: { preflight: 'unknown' },
                quota: { status: 'unknown' },
                cleanup: { status: 'unknown' }
              }
            }
          ]
        })
      )
      expect(calls).toEqual(['flight-deck:ws_1:run-1'])
    })
  )

  it.effect('returns a cursor-bound Flight Deck live snapshot for the exact requested run window', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          RunnerService,
          createRunnerService({
            getFlightDeck: (_actor, workspaceId, input) => {
              // SAFETY: test double; only the members this test exercises are provided.
              calls.push(`flight-deck:${workspaceId}:${(input as { runIds?: string[] }).runIds?.join(',') ?? 'none'}`)

              return Effect.succeed(
                buildRunnerFlightDeck({
                  runners: [projectedRunner({ workspaceId })],
                  replicas: [],
                  workUnits: [],
                  now: toDate('2026-06-01T12:00:00.000Z'),
                  hasMoreRunners: true
                })
              )
            }
          })
        ),
        Context.add(
          LiveEventService,
          // SAFETY: test double; only the members this test exercises are provided.
          LiveEventService.of({
            validateWebCursor: <InputType>(_actor: ActorContext, input: InputType) =>
              Effect.sync(() => {
                // SAFETY: test double; only the members this test exercises are provided.
                calls.push(`cursor:${(input as { afterCursor: string }).afterCursor}`)
              })
          } as never)
        )
      )

      const app = yield* createTestApp(context, humanAuth())

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/runners/flight-deck/live-snapshot', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              runIds: ['run-1'],
              limitPerRunnerRun: 20,
              consistency: 'lower_bound',
              workspaceCursor: 'workspace-cursor'
            })
          })
        )
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({
          snapshot: {
            collection: 'runner_flight_deck',
            scope: { kind: 'workspace', workspaceId: 'ws_1' },
            input: { runIds: ['run-1'], limitPerRunnerRun: 20 },
            lowerBound: 'workspace-cursor',
            isComplete: false
          }
        })
      )
      expect(calls).toEqual(['cursor:workspace-cursor', 'flight-deck:ws_1:run-1'])
    })
  )

  it.effect('claims a canonical Work Unit rather than exposing a StepAttempt', () =>
    Effect.gen(function* () {
      const context = Context.empty().pipe(
        Context.add(
          RunnerService,
          createRunnerService({
            claimWorkUnit: (_actor, runnerId, input) =>
              Effect.succeed({
                workUnit: {
                  kind: 'orchestration',
                  id: 'orchestration-1',
                  teamId: input.teamId ?? 'team-1',
                  runId: 'run-1',
                  loopDigest: 'a'.repeat(64),
                  input: {},
                  granted: [],
                  lease: {
                    leaseOwnerId: runnerId,
                    runnerReplicaId: input.runnerReplicaId,
                    leaseId: 'lease-1',
                    attempt: 1,
                    fencingToken: '1',
                    capacitySlot: input.capacitySlot,
                    leaseExpiresAt: '2026-08-30T00:01:00.000Z',
                    lastHeartbeatAt: '2026-08-30T00:00:00.000Z'
                  },
                  journal: { activities: {}, deferreds: {} },
                  program: { loopId: 'hello', credential: 'credential-1' }
                }
              })
          })
        )
      )

      const app = yield* createTestApp(context, runnerAuth())

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/runners/runner-1/work-units/claim', {
            method: 'POST',
            headers: { authorization: 'Bearer runner-token', 'content-type': 'application/json', ...runnerProtocol },
            body: encodeJsonStringSync({
              teamId: 'team-1',
              runnerReplicaId: 'replica-1',
              capacitySlot: 'slot-1',
              idempotencyKey: 'claim-1'
            })
          })
        )
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({ workUnit: expect.objectContaining({ id: 'orchestration-1' }) })
      )
    })
  )

  it.effect('accepts canonical Work Unit lifecycle mutations', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const context = Context.empty().pipe(
        Context.add(
          RunnerService,
          createRunnerService({
            heartbeatWorkUnit: (_actor, runnerId, input) =>
              Effect.sync(() => {
                calls.push(`heartbeat:${runnerId}:${input.workUnitId}`)

                return { settled: false }
              }),
            completeWorkUnit: (_actor, runnerId, input) =>
              Effect.sync(() => {
                calls.push(`complete:${runnerId}:${input.workUnitId}:${input.outcome.status}`)
              })
          })
        )
      )

      const app = yield* createTestApp(context, runnerAuth())

      const lease = {
        leaseOwnerId: 'runner-1',
        runnerReplicaId: 'replica-1',
        leaseId: 'lease-1',
        attempt: 1,
        fencingToken: '1',
        capacitySlot: 'slot-1'
      }

      for (const [path, body] of [
        ['/heartbeat', { workUnitId: 'attempt-1', lease }],
        [
          '/complete',
          {
            workUnitId: 'attempt-1',
            lease,
            idempotencyKey: 'complete-1',
            outcome: { status: 'failed', failureSummary: 'executor failed' }
          }
        ]
      ] as const) {
        const response = yield* Effect.promise(() =>
          app.handle(
            new Request(`http://localhost/v1/runners/runner-1/work-units${path}`, {
              method: 'POST',
              headers: { authorization: 'Bearer runner-token', 'content-type': 'application/json', ...runnerProtocol },
              body: encodeJsonStringSync(body)
            })
          )
        )

        expect(response.status).toBe(200)
      }

      expect(calls).toEqual(['heartbeat:runner-1:attempt-1', 'complete:runner-1:attempt-1:failed'])
    })
  )
})
