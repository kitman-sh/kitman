import * as Schema from 'effect/Schema'
import { guard, jsonSchema } from './schema'
import type { JsonValue } from './runtime-type'
import { describe, expect, test } from 'vitest'
import {
  findForbiddenRunnerCapabilitiesPath,
  mergeContainersOutsideSlice,
  runnerCapacitySlots,
  RunnerActivityList,
  runnerTakesAgentSteps,
  runnerUpdate,
  servesRepository,
  servesTeam,
  Runner,
  RunnerOwnership,
  RunnerTeamGrant,
  RunnerTeamGrantCreate,
  RunnerCapabilities,
  RunnerCapabilitiesUpdate,
  RunnerCreate,
  RunnerEnvironmentMatchInput,
  RunnerFlightDeck,
  RunnerFlightDeckEvidenceRef,
  RunnerHeartbeatInput,
  RunnerList,
  RunnerReplicaCacheHint,
  RunnerOperationsLiveSnapshot,
  RunnerRegistrationResult,
  RunnerLoopStepMatchInput,
  RunnerStepAttemptClaimInput,
  RunnerStepAttemptCompletion,
  RunnerStepAttemptFailure,
  RunnerStepAttemptHeartbeat,
  RunnerStepAttemptListInput,
  RunnerTeamStepAttemptListInput,
  RunnerWorkUnitWarmStart,
  defaultRunnerCapabilities,
  LoopStepImplementationKinds,
  buildRunnerFlightDeck,
  matchRunnerReplicaForWork,
  matchRunnerToAgentEnvironment,
  matchRunnerToLoopStep,
  deliveryProviderActions,
  type Runner as RunnerValue,
  type RunnerCapabilities as RunnerCapabilitiesValue,
  type AgentEnvironment,
  type RunnerLoopExecutionCapability as RunnerLoopExecutionCapabilityValue,
  type LoopStep
} from './index'

type SchemaProperties = { readonly [property: string]: JsonValue }

function schemaProperties(schema: Schema.Top) {
  // SAFETY: these contracts are Structs, whose JSON Schema is an object schema.
  return (jsonSchema(schema).properties ?? {}) as SchemaProperties
}

function requiredFields(schema: Schema.Top) {
  // SAFETY: as above.
  return (jsonSchema(schema).required ?? []) as readonly string[]
}

function capabilities(overrides: Partial<RunnerCapabilitiesValue> = {}): RunnerCapabilitiesValue {
  return {
    harnesses: ['opencode', 'codex'],
    configWriters: ['opencode'],
    mcpServers: [],
    skillSources: ['skills_sh'],
    providerAuthRefs: ['openai:local_env:OPENAI_API_KEY'],
    sandboxBackends: [],
    deliveryTools: [{ kind: 'gh', available: true, providerHosts: ['github.com'], authenticated: true }],
    bun: { available: true, version: '1.2.0' },
    secretProviderTypes: ['env', 'file'],
    resourceLimits: { ioConcurrency: 2, computeConcurrency: 1, maxMemoryMb: 4096 },
    ...overrides
  }
}

function runCapability(
  overrides: Partial<RunnerLoopExecutionCapabilityValue> = {}
): RunnerLoopExecutionCapabilityValue {
  return {
    supported: true,
    stepKinds: ['built_in_action', 'agent'],
    sandboxBackends: [],
    providerActions: { comment: 'allowed', requestChanges: 'dry_run', approve: 'disabled', merge: 'disabled' },
    ...overrides
  }
}

function runner(overrides: Partial<RunnerValue> = {}): RunnerValue {
  return {
    id: 'runner-1',
    workspaceId: 'ws-1',
    agentIdentityId: 'agent-1',
    ownership: { kind: 'workspace', teamAccess: 'all' },
    teamGrantIds: [],
    credentialHostId: 'host-1',
    name: 'Hermes Lab',
    status: 'active',
    state: { kind: 'online' },
    credentialStatus: 'active',
    capabilities: capabilities(),
    labels: ['linux', 'lab'],
    container: false,
    automaticUpdates: true,
    lastHeartbeatAt: new Date('2026-06-01T12:00:00.000Z').toISOString(),
    createdByUserId: 'user-1',
    createdAt: new Date('2026-06-01T11:00:00.000Z').toISOString(),
    updatedAt: new Date('2026-06-01T12:00:00.000Z').toISOString(),
    ...overrides
  }
}

const projectedStatus = {
  entity: 'runner',
  kind: 'online',
  role: 'success',
  word: 'Online',
  since: null,
  facts: { openProblems: 0 }
} as const

const projectedRunner = (overrides: Partial<RunnerValue> = {}) => ({ ...runner(overrides), projectedStatus })

function environment(overrides: Partial<AgentEnvironment> = {}): AgentEnvironment {
  return {
    harness: 'opencode',
    skills: [
      {
        item: { name: 'tdd', policy: 'required', source: { kind: 'skills_sh', slug: 'tdd' } },
        source: { kind: 'workspace_kit', kitId: 'kit-1' }
      }
    ],
    plugins: [],
    mcpServers: [],
    harnessSettings: [],
    providerAuthRefs: [
      {
        item: { provider: 'openai', policy: 'required', kind: 'local_env', envName: 'OPENAI_API_KEY' },
        source: { kind: 'workspace_kit', kitId: 'kit-1' }
      }
    ],
    runnerSecretRefs: [
      {
        item: { name: 'github', policy: 'required', source: { kind: 'file', pathRef: 'gh-token' } },
        source: { kind: 'workspace_kit', kitId: 'kit-1' }
      }
    ],
    permissions: [],
    hooks: [],
    runtimeConstraints: [
      {
        item: { key: 'bun.available', policy: 'required', value: true },
        source: { kind: 'workspace_kit', kitId: 'kit-1' }
      }
    ],
    sandboxPolicyRequirements: [],
    warnings: [],
    ...overrides
  }
}

function loopStep(overrides: Partial<LoopStep> = {}): LoopStep {
  const schemaRef: LoopStep['inputSchemaRef'] = { kind: 'typebox_ref', name: 'LoopStepIO' }

  return {
    key: 'review-change-request',
    title: 'Review ChangeRequest',
    required: true,
    dependsOn: [],
    requiredContext: [],
    guards: [],
    implementation: { kind: 'built_in_action', action: 'write_provider_comment' },
    inputSchemaRef: schemaRef,
    outputSchemaRef: schemaRef,
    inputBindings: [],
    outputRefs: [],
    allowedCapabilities: [],
    retryPolicy: { maxAttempts: 1, backoff: 'none' },
    timeoutPolicy: { timeoutSeconds: 600 },
    metadata: {},
    ...overrides
  }
}

describe('Runner core contracts', () => {
  test('defaults registration to host execution with no SandboxBackend and no harness choice', () => {
    const defaults = defaultRunnerCapabilities()

    expect(defaults.harnesses).toEqual(['opencode', 'claude-code', 'codex', 'pi'])
    expect(defaults.executionBackends).toEqual(['host'])
    expect(defaults.sandboxBackends).toEqual([])
    expect(defaults.runs).toEqual({
      supported: true,
      stepKinds: [...LoopStepImplementationKinds],
      executionBackends: ['host'],
      sandboxBackends: [],
      providerActions: {
        comment: 'dry_run',
        requestChanges: 'dry_run',
        approve: 'disabled',
        merge: 'disabled',
        release: 'disabled'
      },
      cacheSharingModes: ['runner', 'replica', 'workspace']
    })
  })

  test('keeps the registration profile unclaimable until the runner heartbeats', () => {
    const { lastHeartbeatAt: _never, ...registered } = runner({ capabilities: defaultRunnerCapabilities() })

    const pending = matchRunnerToLoopStep({
      runner: registered,
      loopStep: loopStep(),
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    expect(pending.match).toBe(false)
    expect(pending.reasons).toContain('runner_heartbeat_stale')
  })

  test('accepts only closed ownership variants and selected Team grant inputs', () => {
    const ownershipValidator = guard(RunnerOwnership)
    const grantValidator = guard(RunnerTeamGrantCreate)

    expect(ownershipValidator({ kind: 'workspace', teamAccess: 'all' })).toBe(true)
    expect(ownershipValidator({ kind: 'workspace', teamAccess: 'selected' })).toBe(true)
    expect(ownershipValidator({ kind: 'team', teamId: 'team-1' })).toBe(true)
    expect(ownershipValidator({ kind: 'personal', ownerUserId: 'user-1', teamAccess: 'selected' })).toBe(true)
    expect(Schema.decodeSync(RunnerOwnership)({ kind: 'personal', ownerUserId: 'user-1' })).toEqual({
      kind: 'personal',
      ownerUserId: 'user-1',
      teamAccess: 'all'
    })
    expect(ownershipValidator({ kind: 'workspace', teamAccess: 'all', teamId: 'team-1' })).toBe(false)
    expect(ownershipValidator({ kind: 'team', teamAccess: 'all' })).toBe(false)
    expect(ownershipValidator({ kind: 'personal', ownerUserId: 'user-1', teamId: 'team-1' })).toBe(false)
    expect(grantValidator({ teamId: 'team-1' })).toBe(true)
    expect(grantValidator({ teamId: 'team-1', workspaceId: 'workspace-1' })).toBe(false)
  })

  test('keeps Team grants and normalized ownership on the public runner contract', () => {
    const grantValidator = guard(RunnerTeamGrant)
    expect(
      grantValidator({
        id: 'grant-1',
        runnerId: 'runner-1',
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      })
    ).toBe(true)
    expect(Object.keys(schemaProperties(Runner))).toEqual(expect.arrayContaining(['ownership', 'teamGrantIds']))
    expect(requiredFields(Runner)).toEqual(expect.arrayContaining(['ownership', 'teamGrantIds']))
  })

  test('marks the fixed Runner Operations handoff window as incomplete', () => {
    const snapshot = {
      overview: { runners: [], stepAttempts: [] },
      snapshot: {
        source: 'http_snapshot',
        collection: 'runner_operations',
        scope: { kind: 'team', workspaceId: 'workspace-1', teamId: 'team-1' },
        window: {
          runnerLimit: 50,
          loopLimit: 50,
          recentRunsPerLoop: 3,
          stepAttemptsPerRunnerRun: 10
        },
        capturedAt: '2026-07-18T10:00:00.000Z',
        consistency: 'lower_bound',
        lowerBound: 'opaque-workspace-cursor',
        isComplete: false
      }
    }

    const validator = guard(RunnerOperationsLiveSnapshot)
    expect(validator(snapshot)).toBe(true)
    expect(
      validator({
        ...snapshot,
        snapshot: { ...snapshot.snapshot, isComplete: true }
      })
    ).toBe(false)
    expect(
      validator({
        ...snapshot,
        snapshot: { ...snapshot.snapshot, window: { ...snapshot.snapshot.window, runnerLimit: 51 } }
      })
    ).toBe(false)
  })

  test('admits only a fresh healthy accepting replica, whatever its reported work', () => {
    const now = new Date('2026-06-01T12:01:00.000Z')

    const result = matchRunnerReplicaForWork({
      runner: runner(),
      replica: {
        id: 'replica-1',
        workspaceId: 'ws-1',
        runnerId: 'runner-1',
        name: 'replica',
        status: 'active',
        healthStatus: 'healthy',
        drainState: 'accepting',
        capacity: { ioConcurrency: 1 },
        cacheHints: [],
        telemetry: { activeWorkUnits: 1 },
        lastHeartbeatAt: now.toISOString(),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString()
      },
      now
    })

    expect(result).toEqual({ replicaId: 'replica-1', match: true, reasons: [], evaluatedAt: now.toISOString() })
  })

  test('admits a degraded replica, one under host pressure, while it accepts work, and not once it drains', () => {
    const now = new Date('2026-06-01T12:01:00.000Z')

    const admitted = (drainState: 'accepting' | 'draining') =>
      matchRunnerReplicaForWork({
        runner: runner(),
        replica: {
          id: 'replica-1',
          workspaceId: 'ws-1',
          runnerId: 'runner-1',
          name: 'replica',
          status: 'active',
          healthStatus: 'degraded',
          drainState,
          capacity: { ioConcurrency: 1 },
          cacheHints: [],
          telemetry: { activeWorkUnits: 1 },
          lastHeartbeatAt: now.toISOString(),
          createdAt: now.toISOString(),
          updatedAt: now.toISOString()
        },
        now
      }).reasons

    expect(admitted('accepting')).toEqual([])
    expect(admitted('draining')).toEqual(['replica_not_accepting'])
  })

  test('admits a claim for deploys alone while its replica drains only under memory pressure', () => {
    const now = new Date('2026-06-01T12:01:00.000Z')

    const refused = (
      healthStatus: 'healthy' | 'degraded',
      overrides: Partial<RunnerValue> = {},
      deployOnly: boolean | undefined = true
    ) =>
      matchRunnerReplicaForWork({
        runner: runner(overrides),
        replica: {
          id: 'replica-1',
          workspaceId: 'ws-1',
          runnerId: 'runner-1',
          name: 'replica',
          status: 'active',
          healthStatus,
          drainState: 'draining',
          capacity: { ioConcurrency: 1 },
          cacheHints: [],
          telemetry: { activeWorkUnits: 1 },
          lastHeartbeatAt: now.toISOString(),
          createdAt: now.toISOString(),
          updatedAt: now.toISOString()
        },
        now,
        ...(deployOnly === undefined ? undefined : { deployOnly })
      }).reasons

    const problem = (code: 'memory_pressure' | 'disk_low') =>
      ({ code, message: code, fix: 'Wait.', startedAt: now.toISOString() }) as const

    const reporting = (...codes: ('memory_pressure' | 'disk_low')[]) => ({
      state: { kind: 'needs_attention' as const, problems: codes.map(problem) }
    })

    expect(refused('degraded', reporting('memory_pressure'))).toEqual([])
    expect(refused('degraded', reporting('memory_pressure'), false)).toEqual(['replica_not_accepting'])
    expect(refused('degraded', reporting('memory_pressure', 'disk_low'))).toEqual(['replica_not_accepting'])
    expect(
      refused('degraded', {
        ...reporting('memory_pressure'),
        updateDrain: { version: '0.176.1', since: now.toISOString(), until: now.toISOString(), waitingFor: [] }
      })
    ).toEqual(['replica_not_accepting'])
    expect(refused('healthy')).toEqual(['replica_not_accepting'])
  })

  test('accepts only safe cache hints and warm-start timing metadata', () => {
    const digest = 'a'.repeat(64)
    const key = `runner-cache:dependency:${digest}`

    const hint = {
      key,
      sharing: 'runner' as const,
      warmed: true,
      cacheClass: 'dependency',
      developmentEnvironmentHash: digest,
      agentEnvironmentHash: digest,
      sandboxPolicyHash: digest,
      secretScopeHash: digest,
      cacheState: 'hit' as const
    }

    const warmStart = {
      strategy: 'best_effort' as const,
      sharing: 'runner' as const,
      cacheHits: [{ key, sharing: 'runner' as const, validated: true }],
      cacheMisses: [],
      executedOperations: 1,
      skippedOperations: 2,
      phaseTimings: [
        {
          phase: 'dependency_restore',
          mode: 'warm' as const,
          durationMs: 20,
          cacheState: 'hit' as const,
          cacheKey: key
        }
      ],
      invalidations: [{ cacheClass: 'dependency', key, reason: 'lockfile_changed' }],
      environmentHashes: {
        developmentEnvironmentHash: digest,
        agentEnvironmentHash: digest,
        sandboxPolicyHash: digest,
        secretScopeHash: digest
      }
    }

    expect(guard(RunnerReplicaCacheHint)(hint)).toBe(true)
    expect(guard(RunnerReplicaCacheHint)({ ...hint, key: '/runner/cache' })).toBe(false)
    expect(guard(RunnerWorkUnitWarmStart)(warmStart)).toBe(true)
    expect(
      guard(RunnerWorkUnitWarmStart)({
        ...warmStart,
        phaseTimings: [{ ...warmStart.phaseTimings[0], durationMs: -1 }]
      })
    ).toBe(false)
  })

  test('defines registration, heartbeat, capability update, list, and match inputs', () => {
    expect(Object.keys(schemaProperties(RunnerCreate))).toEqual([
      'name',
      'ownership',
      'teamId',
      'role',
      'capabilities',
      'labels'
    ])
    expect(requiredFields(RunnerCreate)).toEqual(['name'])
    expect(guard(RunnerCreate)({ name: 'Dynamic runner' })).toBe(true)
    expect(Object.keys(schemaProperties(RunnerRegistrationResult))).toEqual(['runner', 'agentCredential', 'setup'])
    expect(Object.keys(schemaProperties(RunnerHeartbeatInput))).toEqual([
      'version',
      'container',
      'problems',
      'runnerReplicaId',
      'capabilities',
      'labels',
      'environmentSettings',
      'appliedSettings',
      'updateDrain',
      'servicesUpdate'
    ])
    expect(Object.keys(schemaProperties(RunnerCapabilitiesUpdate))).toEqual(['capabilities', 'labels'])
    expect(Object.keys(schemaProperties(RunnerList))).toEqual(['items'])
    expect(requiredFields(RunnerEnvironmentMatchInput)).toEqual(['runnerId', 'agentEnvironment'])
    expect(requiredFields(RunnerLoopStepMatchInput)).toEqual(['runnerId', 'loopStep'])
  })

  test('uses attempt identities for the canonical runner lifecycle inputs', () => {
    expect(requiredFields(RunnerStepAttemptListInput)).toEqual(['runId'])
    expect(requiredFields(RunnerTeamStepAttemptListInput)).toEqual(['teamId'])
    expect(requiredFields(RunnerStepAttemptClaimInput)).toEqual([
      'attemptId',
      'runnerReplicaId',
      'capacitySlot',
      'idempotencyKey'
    ])
    expect(requiredFields(RunnerStepAttemptHeartbeat)).toEqual([
      'attemptId',
      'runnerReplicaId',
      'leaseId',
      'fencingToken',
      'capacitySlot'
    ])
    expect(requiredFields(RunnerStepAttemptCompletion)).toEqual([
      'attemptId',
      'runnerReplicaId',
      'leaseId',
      'fencingToken',
      'capacitySlot',
      'idempotencyKey',
      'result'
    ])
    expect(requiredFields(RunnerStepAttemptFailure)).toEqual([
      'attemptId',
      'runnerReplicaId',
      'leaseId',
      'fencingToken',
      'capacitySlot',
      'idempotencyKey',
      'failureSummary',
      'outcome'
    ])
    expect(guard(RunnerStepAttemptClaimInput)({ workflowRunId: 'legacy-run' })).toBe(false)
  })

  test('takes the provider ids a Harness is signed in to, bounded, and nothing more about them', () => {
    const validator = guard(RunnerCapabilities)

    const reports = (harnessProviders: JsonValue) => validator({ ...capabilities(), harnessProviders })

    expect(reports({ opencode: ['google-ai-plan', 'opencode-go'] })).toBe(true)
    expect(reports({ opencode: [] })).toBe(true)
    expect(reports({ opencode: [''] })).toBe(false)
    expect(reports({ opencode: ['p'.repeat(161)] })).toBe(false)
    expect(reports({ opencode: Array.from({ length: 101 }, (_, index) => `provider-${index}`) })).toBe(false)
    expect(reports({ opencode: [{ id: 'google-ai-plan', token: 'secret' }] })).toBe(false)
    expect(
      reports(Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`harness-${index}`, ['provider']])))
    ).toBe(false)
  })

  test('validates known runner capability shapes', () => {
    const validator = guard(RunnerCapabilities)

    expect(validator(capabilities({ secretProviderTypes: ['env', 'file', 'exec'] }))).toBe(true)
    // SAFETY: an unsupported secret provider is supplied on purpose to exercise validation.
    expect(validator(capabilities({ secretProviderTypes: ['vault'] as never }))).toBe(false)
    expect(validator({ ...capabilities(), token: 'secret' })).toBe(false)
    expect(
      validator({
        ...capabilities(),
        sandboxCapabilities: [
          {
            implementation: 'srt',
            version: '1',
            moduleLoading: true,
            longLivedProcesses: true,
            services: false,
            tunnels: false,
            processIsolation: true,
            filesystemIsolation: false,
            networkIsolation: false,
            resourceEnforcement: false
          }
        ]
      })
    ).toBe(true)
  })

  test('matches AgentEnvironment requirements against healthy recent runner capabilities', () => {
    const result = matchRunnerToAgentEnvironment({
      runner: runner(),
      agentEnvironment: environment(),
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    expect(result.match).toBe(true)
    expect(result.reasons).toEqual([])
  })

  test('reports missing Sync Kit MCP, skill, and exact provider auth capabilities', () => {
    const result = matchRunnerToAgentEnvironment({
      runner: runner({
        capabilities: capabilities({
          mcpServers: [],
          skillSources: [],
          providerAuthRefs: []
        })
      }),
      agentEnvironment: environment({
        mcpServers: [
          {
            item: {
              name: 'kitman',
              policy: 'required',
              transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] }
            },
            source: { kind: 'workspace_kit', kitId: 'kit-1' }
          }
        ]
      }),
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    expect(result.match).toBe(false)
    expect(result.reasons).toEqual(
      expect.arrayContaining([
        'mcp_server_not_supported:kitman',
        'skill_source_not_supported:skills_sh',
        'provider_auth_ref_not_supported:openai:local_env:OPENAI_API_KEY'
      ])
    )
  })

  test('fails closed for stale or incapable runners', () => {
    const stale = matchRunnerToAgentEnvironment({
      runner: runner({ lastHeartbeatAt: new Date('2026-06-01T11:55:00.000Z').toISOString() }),
      agentEnvironment: environment(),
      now: new Date('2026-06-01T12:01:00.000Z'),
      staleAfterSeconds: 120
    })

    const incapable = matchRunnerToAgentEnvironment({
      runner: runner({
        capabilities: capabilities({
          harnesses: ['codex'],
          configWriters: ['codex'],
          bun: { available: false },
          secretProviderTypes: ['env']
        })
      }),
      agentEnvironment: environment(),
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    expect(stale).toMatchObject({ match: false, reasons: ['runner_heartbeat_stale'] })
    expect(incapable.match).toBe(false)
    expect(incapable.reasons).toEqual(
      expect.arrayContaining([
        'harness_not_supported:opencode',
        'config_writer_not_supported:opencode',
        'secret_provider_not_supported:file',
        'bun_not_available'
      ])
    )
  })

  test('required selectors and required extensions constrain runner matching', () => {
    const selectorStep = loopStep({
      implementation: {
        kind: 'agent',
        taskIdRef: 'trigger.taskId',
        agentId: 'agent-task-executor',
        harness: { implementation: 'codex', kind: 'required' },
        sandbox: { implementation: 'docker', kind: 'required' },
        extensions: [
          { extensionId: 'acme.native', version: 1, policy: 'required' },
          { extensionId: 'acme.optional', version: 2, policy: 'optional' }
        ]
      }
    })

    const matching = matchRunnerToLoopStep({
      runner: runner({
        capabilities: capabilities({
          harnesses: ['codex'],
          sandboxBackends: ['docker'],
          nativeExtensions: ['acme.native@1'],
          runs: runCapability({ stepKinds: ['agent'] })
        })
      }),
      loopStep: selectorStep,
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    const missingHarness = matchRunnerToLoopStep({
      runner: runner({
        capabilities: capabilities({
          harnesses: ['opencode'],
          sandboxBackends: ['docker'],
          nativeExtensions: ['acme.native@1'],
          runs: runCapability({ stepKinds: ['agent'] })
        })
      }),
      loopStep: selectorStep,
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    const missingSandbox = matchRunnerToLoopStep({
      runner: runner({
        capabilities: capabilities({
          harnesses: ['codex'],
          nativeExtensions: ['acme.native@1'],
          runs: runCapability({ stepKinds: ['agent'] })
        })
      }),
      loopStep: selectorStep,
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    const missingExtension = matchRunnerToLoopStep({
      runner: runner({
        capabilities: capabilities({
          harnesses: ['codex'],
          sandboxBackends: ['docker'],
          runs: runCapability({ stepKinds: ['agent'] })
        })
      }),
      loopStep: selectorStep,
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    const preferredFallback = matchRunnerToLoopStep({
      runner: runner({ capabilities: capabilities({ runs: runCapability({ stepKinds: ['agent'] }) }) }),
      loopStep: loopStep({
        implementation: {
          kind: 'agent',
          taskIdRef: 'trigger.taskId',
          agentId: 'agent-task-executor',
          harness: { implementation: 'pi', kind: 'preferred' },
          sandbox: { implementation: 'docker', kind: 'preferred' }
        }
      }),
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    // The optional extension is absent everywhere above; only the required
    // one blocks. Preferred selectors may fall back to the runner defaults.
    expect(matching.match).toBe(true)
    expect(missingHarness).toMatchObject({ match: false })
    expect(missingHarness.reasons).toContain('harness_not_supported:codex')
    expect(missingSandbox).toMatchObject({ match: false })
    expect(missingSandbox.reasons).toContain('sandbox_backend_not_supported:docker')
    expect(missingExtension).toMatchObject({ match: false })
    expect(missingExtension.reasons).toContain('native_extension_not_supported:acme.native@1')
    expect(preferredFallback.match).toBe(true)
  })

  test('matches LoopStep requirements against fresh Loop-capable runners', () => {
    const capable = matchRunnerToLoopStep({
      runner: runner({
        capabilities: capabilities({
          runs: runCapability(),
          resourceLimits: { maxRunSeconds: 1800 }
        })
      }),
      loopStep: loopStep(),
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    const missingLoopSupport = matchRunnerToLoopStep({
      runner: runner(),
      loopStep: loopStep(),
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    const providerActionBlocked = matchRunnerToLoopStep({
      runner: runner({ capabilities: capabilities({ runs: runCapability() }) }),
      loopStep: loopStep({
        implementation: { kind: 'built_in_action', action: 'merge_provider_change_request' }
      }),
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    const packageRefBlocked = matchRunnerToLoopStep({
      runner: runner({ capabilities: capabilities({ runs: runCapability({ stepKinds: ['agent'] }) }) }),
      loopStep: loopStep({
        implementation: {
          kind: 'package_ref',
          package: {
            packageName: '@acme/loop-review',
            version: '1.0.0',
            entrypoint: 'review',
            source: { mode: 'direct' }
          }
        }
      }),
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    expect(capable.match).toBe(true)
    expect(capable.reasons).toEqual([])
    expect(missingLoopSupport).toMatchObject({ match: false, reasons: ['loop_execution_not_supported'] })
    expect(providerActionBlocked.reasons).toContain('provider_action_not_allowed:merge')
    expect(packageRefBlocked.reasons).toContain('loop_step_kind_not_supported:package_ref')

    const universal = matchRunnerToLoopStep({
      runner: runner({ capabilities: defaultRunnerCapabilities() }),
      loopStep: loopStep({
        implementation: {
          kind: 'package_ref',
          package: {
            packageName: '@acme/loop-review',
            version: '1.0.0',
            entrypoint: 'review',
            source: { mode: 'direct' }
          }
        }
      }),
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    expect(universal.match).toBe(true)

    const universalHerdr = matchRunnerToLoopStep({
      runner: runner({ capabilities: defaultRunnerCapabilities() }),
      loopStep: loopStep({
        implementation: { kind: 'agent', taskIdRef: 'trigger.taskId', agentId: 'agent-1', runtimeKind: 'herdr' }
      }),
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    expect(universalHerdr.match).toBe(true)
  })

  test("gates approve, merge and release on the Team's delivery mode, and leaves comments to the Runner", () => {
    const able = runCapability({
      providerActions: {
        comment: 'allowed',
        requestChanges: 'dry_run',
        approve: 'allowed',
        merge: 'allowed',
        release: 'allowed'
      }
    })

    expect(deliveryProviderActions(able.providerActions, 'gated')).toEqual({
      comment: 'allowed',
      requestChanges: 'dry_run',
      approve: 'gated',
      merge: 'gated',
      release: 'gated'
    })
    expect(deliveryProviderActions(able.providerActions, 'auto')).toEqual({
      comment: 'allowed',
      requestChanges: 'dry_run',
      approve: 'allowed',
      merge: 'allowed',
      release: 'allowed'
    })
    expect(
      deliveryProviderActions(
        { comment: 'disabled', requestChanges: 'disabled', approve: 'dry_run', merge: 'disabled' },
        'gated'
      )
    ).toEqual({
      comment: 'disabled',
      requestChanges: 'disabled',
      approve: 'dry_run',
      merge: 'disabled',
      release: 'disabled'
    })

    const fresh = runner({ capabilities: capabilities({ runs: able }) })

    const matched = (action: string, delivery?: 'gated' | 'auto', decidedByPerson?: boolean) =>
      matchRunnerToLoopStep({
        runner: fresh,
        loopStep: loopStep({ implementation: { kind: 'built_in_action', action } }),
        now: new Date('2026-06-01T12:01:00.000Z'),
        ...(delivery === undefined ? undefined : { delivery }),
        ...(decidedByPerson === undefined ? undefined : { decidedByPerson })
      })

    expect(matched('merge_provider_change_request', 'gated')).toMatchObject({
      match: false,
      reasons: ['provider_action_gated:merge']
    })
    expect(matched('merge_provider_change_request', 'auto')).toMatchObject({ match: true, reasons: [] })
    expect(matched('merge_provider_change_request', 'gated', true)).toMatchObject({ match: true, reasons: [] })
    expect(matched('approve_provider_change_request')).toMatchObject({
      match: false,
      reasons: ['provider_action_gated:approve']
    })
    expect(matched('approve_provider_change_request', undefined, true)).toMatchObject({ match: true, reasons: [] })
    expect(matched('write_provider_comment', 'gated')).toMatchObject({ match: true, reasons: [] })
  })

  test('fails closed when signed preflight, quota, and cleanup evidence are unavailable', () => {
    const flightDeck = buildRunnerFlightDeck({
      runners: [projectedRunner()],
      replicas: [],
      workUnits: [],
      now: new Date('2026-06-01T12:01:00.000Z')
    })

    expect(flightDeck.runners[0]?.diagnostics).toMatchObject({
      readiness: {
        status: 'blocked',
        reasons: expect.arrayContaining(['signed_preflight_evidence_unavailable'])
      },
      claimability: {
        status: 'not_claimable',
        reasons: expect.arrayContaining(['signed_preflight_acceptance_required'])
      },
      trust: {
        status: 'unknown',
        preflight: 'unknown',
        enrollment: 'unknown'
      },
      quota: { status: 'unknown' },
      cleanup: { status: 'unknown' }
    })
    expect(flightDeck.runners[0]?.diagnostics?.claimability.status).not.toBe('claimable')
  })

  test('builds a Flight Deck read model for runner replicas and WorkUnits', () => {
    const now = new Date('2026-06-01T12:02:00.000Z')

    const replicas = [
      {
        id: 'replica-1',
        workspaceId: 'ws-1',
        runnerId: 'runner-1',
        name: 'pod-0',
        status: 'active' as const,
        healthStatus: 'healthy' as const,
        drainState: 'accepting' as const,
        capacity: { ioConcurrency: 2 },
        cacheHints: [{ key: 'repo-binding:repo-1', sharing: 'replica' as const, warmed: true }],
        placement: { kind: 'kubernetes', label: 'kitman-runner-0', zone: 'eu-1' },
        telemetry: { activeWorkUnits: 1, cacheHitRate: 0.75 },
        lastHeartbeatAt: '2026-06-01T12:01:30.000Z',
        createdAt: '2026-06-01T11:00:00.000Z',
        updatedAt: '2026-06-01T12:01:30.000Z'
      },
      {
        id: 'replica-2',
        workspaceId: 'ws-1',
        runnerId: 'runner-1',
        name: 'pod-1',
        status: 'stopped' as const,
        healthStatus: 'degraded' as const,
        drainState: 'draining' as const,
        capacity: { ioConcurrency: 1 },
        cacheHints: [],
        telemetry: { activeWorkUnits: 1 },
        lastHeartbeatAt: '2026-06-01T11:55:00.000Z',
        createdAt: '2026-06-01T11:00:00.000Z',
        updatedAt: '2026-06-01T11:55:00.000Z'
      }
    ]

    const workUnits = [
      {
        kind: 'step_attempt' as const,
        id: 'work-unit-1',
        workspaceId: 'ws-1',
        teamId: 'team-1',
        runId: 'run-1',
        loopId: 'loop-1',
        stepKey: 'launch-plan',
        attempt: 1,
        status: 'claimed' as const,
        lease: {
          runnerReplicaId: 'replica-1',
          leaseExpiresAt: '2026-06-01T12:01:59.000Z',
          lastHeartbeatAt: '2026-06-01T12:01:50.000Z'
        },
        capacity: { maxRunSeconds: 600 },
        capabilities: [],
        environment: { harness: 'codex' as const, configWriterRequired: true },
        caches: [{ key: 'repo-binding:repo-1', strategy: 'best_effort' as const, sharing: 'replica' as const }],
        warmStart: {
          strategy: 'best_effort' as const,
          sharing: 'replica' as const,
          cacheHits: [{ key: 'repo-binding:repo-1', sharing: 'replica' as const, validated: true }],
          cacheMisses: ['dependency-cache:team-1'],
          executedOperations: 1,
          skippedOperations: 2
        },
        sandbox: { sandboxBackend: 'host', failClosed: true },
        materialization: {
          sourceMode: 'repo_binding' as const,
          repoBindingId: 'repo-1',
          materialRef: 'repo-binding:repo-1'
        },
        createdAt: '2026-06-01T12:00:00.000Z',
        updatedAt: '2026-06-01T12:01:50.000Z'
      },
      {
        kind: 'step_attempt' as const,
        id: 'work-unit-2',
        workspaceId: 'ws-1',
        teamId: 'team-1',
        runId: 'run-1',
        loopId: 'loop-1',
        stepKey: 'review-stack',
        attempt: 1,
        status: 'blocked' as const,
        lease: {},
        capacity: { maxRunSeconds: 1200 },
        capabilities: [],
        sandbox: { sandboxBackend: 'docker', failClosed: true },
        materialization: { sourceMode: 'none' as const },
        createdAt: '2026-06-01T12:00:00.000Z',
        updatedAt: '2026-06-01T12:01:00.000Z'
      }
    ]

    const flightDeck = buildRunnerFlightDeck({
      runners: [
        projectedRunner({
          capabilities: capabilities({ harnesses: ['codex'], sandboxBackends: ['docker'] }),
          lastHeartbeatAt: '2026-06-01T12:01:45.000Z'
        })
      ],
      replicas,
      workUnits,
      matchReasons: { 'work-unit-2': ['workflow_sandbox_backend_not_supported:docker'] },
      now,
      staleAfterSeconds: 120
    })

    expect(guard(RunnerFlightDeck)(flightDeck)).toBe(true)
    expect(flightDeck.metrics).toMatchObject({
      runnerCount: 1,
      replicaCount: 2,
      acceptingReplicaCount: 1,
      activeWorkUnitCount: 0,
      blockedWorkUnitCount: 1,
      warmCacheHits: 1,
      warmCacheMisses: 1,
      staleReplicaCount: 0
    })
    expect(flightDeck.runners[0]).toMatchObject({
      runnerId: 'runner-1',
      replicaCount: 2,
      acceptingReplicas: 1,
      activeWorkUnits: 0,
      blockers: [],
      projectedStatus
    })
    expect(flightDeck.runners[0]?.replicas.map(replica => replica.heartbeatAgeSeconds)).toEqual([30, 420])
    expect(flightDeck.workUnits[0]).toMatchObject({
      workUnitId: 'work-unit-1',
      runnerReplicaId: 'replica-1',
      heartbeatAgeSeconds: 10,
      cacheStrategy: 'best_effort',
      cachePhase: 'mixed',
      warmCacheHits: 1,
      warmCacheMisses: 1,
      participant: 'codex',
      commandPhase: 'preparation',
      queueAgeSeconds: 120,
      elapsedSeconds: 120,
      materializationSourceMode: 'repo_binding',
      fencePresent: false,
      evidenceRefs: [
        { kind: 'work_unit', id: 'work-unit-1' },
        { kind: 'run', id: 'run-1' },
        { kind: 'runner_replica', id: 'replica-1' }
      ]
    })
    expect(flightDeck.workUnits[1]).toMatchObject({
      workUnitId: 'work-unit-2',
      cachePhase: 'not_required',
      commandPhase: 'blocked',
      currentBlocker: 'workflow_sandbox_backend_not_supported:docker',
      queueAgeSeconds: 120,
      elapsedSeconds: 60,
      blockers: ['workflow_sandbox_backend_not_supported:docker']
    })

    const firstWorkUnit = workUnits[0]

    if (firstWorkUnit === undefined) throw new Error('Expected first Runner FlightDeck work unit fixture')

    const unsafeEvidenceFlightDeck = buildRunnerFlightDeck({
      runners: [projectedRunner()],
      replicas: [],
      workUnits: [{ ...firstWorkUnit, id: 'https://runner.example/raw.log' }],
      now
    })

    expect(guard(RunnerFlightDeck)(unsafeEvidenceFlightDeck)).toBe(true)
    expect(unsafeEvidenceFlightDeck.workUnits[0]?.evidenceRefs).toEqual(
      expect.arrayContaining([{ kind: 'work_unit', id: 'redacted' }])
    )
    expect(guard(RunnerFlightDeckEvidenceRef)({ kind: 'work_unit', id: 'raw.log' })).toBe(false)

    const secondWorkUnit = workUnits[1]

    if (secondWorkUnit === undefined) throw new Error('Expected second Runner FlightDeck work unit fixture')

    const blockedWithoutMatchReason = buildRunnerFlightDeck({
      runners: [projectedRunner()],
      replicas: [],
      workUnits: [{ ...secondWorkUnit }],
      now
    })

    expect(blockedWithoutMatchReason.workUnits[0]).toMatchObject({
      currentBlocker: 'work_unit_blocked',
      blockers: ['work_unit_blocked']
    })
  })
})

describe('servesTeam', () => {
  test.each<[string, RunnerValue['ownership'], readonly string[], boolean]>([
    ['its own Team', { kind: 'team', teamId: 'team-1' }, [], true],
    ['not another Team', { kind: 'team', teamId: 'team-2' }, [], false],
    ['every Team of its Workspace', { kind: 'workspace', teamAccess: 'all' }, [], true],
    ['a Team granted to it', { kind: 'workspace', teamAccess: 'selected' }, ['team-1'], true],
    ['not a Team it was never granted', { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'selected' }, [], false]
  ])('a Runner serves %s', (_name, ownership, teamGrantIds, serves) => {
    expect(servesTeam({ ownership, teamGrantIds }, 'team-1')).toBe(serves)
  })
})

describe('servesRepository', () => {
  const shared = { kind: 'workspace', teamAccess: 'selected' } as const
  const personal = { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'selected' } as const

  test.each<[string, RunnerValue['ownership'], readonly string[], string | undefined, boolean]>([
    ["its Team's", { kind: 'team', teamId: 'team-1' }, [], 'team-1', true],
    ["not another Team's", shared, ['team-2'], 'team-1', false],
    ["the Workspace's own, as a Team's Runner", { kind: 'team', teamId: 'team-1' }, [], undefined, true],
    ["the Workspace's own, for every Team", { kind: 'workspace', teamAccess: 'all' }, [], undefined, true],
    ["the Workspace's own, for a Team granted to it", shared, ['team-1'], undefined, true],
    ["not the Workspace's own while it serves no Team", shared, [], undefined, false],
    ["the Workspace's own, for its owner's Runs in no Team", personal, [], undefined, true]
  ])('a Runner works in %s', (_name, ownership, teamGrantIds, teamId, serves) => {
    expect(servesRepository({ ownership, teamGrantIds }, teamId)).toBe(serves)
  })
})

describe('runnerTakesAgentSteps', () => {
  test('a Runner that advertises no agent step kind takes no agent Steps', () => {
    const { runs, ...withoutRuns } = defaultRunnerCapabilities()

    expect(runnerTakesAgentSteps({ ...withoutRuns })).toBe(true)
    expect(runnerTakesAgentSteps({ ...withoutRuns, ...(runs === undefined ? undefined : { runs }) })).toBe(true)
    expect(
      runnerTakesAgentSteps({
        ...withoutRuns,
        ...(runs === undefined ? undefined : { runs: { ...runs, stepKinds: [] } })
      })
    ).toBe(false)
  })
})

describe('runnerUpdate', () => {
  const runner = (version: string, latestVersion: string, container = false) => ({
    version,
    latestVersion,
    container,
    automaticUpdates: true
  })

  test.each([
    ['0.10.93', '0.11.0'],
    ['0.10.104', '0.11.0'],
    ['0.11.0', '0.11.1'],
    ['0.11.0-rc.6', '0.11.0'],
    ['0.10.51-101-gbd2b2002', '0.10.52'],
    ['0.11.0-rc.6-2-g9610768a', '0.11.0'],
    ['v0.10.93', '0.11.0']
  ])('updates a Runner on %s to the stable %s its control plane serves', (version, latestVersion) => {
    expect(runnerUpdate(runner(version, latestVersion))).toEqual({
      from: version,
      version: latestVersion,
      how: 'automatic'
    })
  })

  test.each([
    ['the same release', '0.11.0', '0.11.0'],
    ['an older release, as mid-deploy', '0.11.1', '0.11.0'],
    ['a release candidate', '0.10.93', '0.11.0-rc.6'],
    ['a dev build', '0.10.93', '0.11.0-3-g9610768a'],
    ['the release a dev build of the Runner came after', '0.11.0-3-g9610768a', '0.11.0'],
    ['the default image build', '0.10.93', '0.0.0-dev'],
    ['no release version', '0.10.93', 'dev']
  ])('leaves a Runner alone when its control plane serves %s', (_, version, latestVersion) => {
    expect(runnerUpdate(runner(version, latestVersion))).toBeUndefined()
  })

  describe('on the next channel', () => {
    const onNext = (version: string, latestVersion: string) => ({
      ...runner(version, latestVersion),
      releaseChannel: 'next' as const
    })

    test.each([
      ['0.11.7', '0.12.0-rc.5'],
      ['0.12.0-rc.4', '0.12.0-rc.5'],
      ['0.12.0-rc.9', '0.12.0-rc.10'],
      ['0.12.0-rc.5', '0.12.0']
    ])('updates a Runner on %s to the %s its control plane serves', (version, latestVersion) => {
      expect(runnerUpdate(onNext(version, latestVersion))).toEqual({
        from: version,
        version: latestVersion,
        how: 'automatic'
      })
    })

    test.each([
      ['the release candidate it runs', '0.12.0-rc.5', '0.12.0-rc.5'],
      ['an older release candidate', '0.12.0-rc.5', '0.12.0-rc.4'],
      ['a dev build', '0.11.7', '0.12.0-3-g9610768a'],
      ['a dev build of a release candidate', '0.11.7', '0.12.0-rc.5-2-g9610768a']
    ])('leaves a Runner alone when its control plane serves %s', (_, version, latestVersion) => {
      expect(runnerUpdate(onNext(version, latestVersion))).toBeUndefined()
    })
  })

  test('back on stable, keeps a Runner on a release candidate until a newer stable release', () => {
    expect(runnerUpdate({ ...runner('0.12.0-rc.5', '0.11.7'), releaseChannel: 'stable' })).toBeUndefined()
    expect(runnerUpdate({ ...runner('0.12.0-rc.5', '0.12.0-rc.6'), releaseChannel: 'stable' })).toBeUndefined()
    expect(runnerUpdate({ ...runner('0.12.0-rc.5', '0.12.0'), releaseChannel: 'stable' })?.version).toBe('0.12.0')
  })

  test('names the release a container Runner should run instead of updating it', () => {
    expect(runnerUpdate(runner('0.10.93', '0.11.0', true))).toEqual({
      from: '0.10.93',
      version: '0.11.0',
      how: 'container'
    })
  })
})

describe('runnerCapacitySlots', () => {
  test('adds its live replicas’ slots, and offers none when they offer none', () => {
    expect(runnerCapacitySlots([2, 3])).toBe(5)
    expect(runnerCapacitySlots([0])).toBeUndefined()
    expect(runnerCapacitySlots([])).toBeUndefined()
  })

  test('stays within the activity it is sent in when the replicas offer past the largest safe whole number', () => {
    const capacitySlots = runnerCapacitySlots([4_503_599_627_370_496, 4_503_599_627_370_496])

    expect(capacitySlots).toBe(Number.MAX_SAFE_INTEGER)
    expect(
      Schema.is(RunnerActivityList)({
        items: [{ runnerId: '01a23879-607c-7599-adbc-aab257b6d6e2', working: [], capacitySlots }]
      })
    ).toBe(true)
  })
})

describe('mergeContainersOutsideSlice', () => {
  const outside = [
    { containers: 'The Docker containers its Steps and checks start', reason: 'its daemon runs as root' }
  ]

  const rootful = { replicaId: 'replica-1', replicaName: 'replica-desk', outside }

  test("keeps a live replica's report until it sends its own, and drops a report with nothing outside", () => {
    const live = new Map([
      ['replica-1', 'replica-desk'],
      ['replica-2', 'replica-lab']
    ])

    expect(
      mergeContainersOutsideSlice(
        [rootful],
        [{ replicaId: 'replica-2', replicaName: 'replica-lab', outside: [] }],
        live
      )
    ).toEqual([rootful])
    expect(mergeContainersOutsideSlice([rootful], undefined, live)).toEqual([rootful])
    expect(mergeContainersOutsideSlice([rootful], [{ ...rootful, outside: [] }], live)).toEqual([])
  })

  test('drops the report of a replica no longer live', () => {
    expect(mergeContainersOutsideSlice([rootful], undefined, new Map([['replica-2', 'replica-lab']]))).toEqual([])
  })

  test('keeps the order of unchanged reports, one per replica under its registered name, and every live one', () => {
    const lab = { replicaId: 'replica-2', replicaName: 'replica-lab', outside }

    const live = new Map([
      ['replica-1', 'replica-desk'],
      ['replica-2', 'replica-lab']
    ])

    expect(mergeContainersOutsideSlice([rootful, lab], [rootful], live)).toEqual([rootful, lab])
    expect(
      mergeContainersOutsideSlice(
        [],
        [
          { ...lab, replicaName: 'replica-desk' },
          { ...lab, outside: [] }
        ],
        live
      )
    ).toEqual([])
    expect(mergeContainersOutsideSlice([], [{ ...lab, replicaName: 'replica-desk' }], live)).toEqual([lab])

    const many = Array.from({ length: 70 }, (_, index) => ({
      replicaId: `r${index}`,
      replicaName: `r${index}`,
      outside
    }))

    const merged = mergeContainersOutsideSlice(
      many,
      undefined,
      new Map(many.map(report => [report.replicaId, report.replicaName]))
    )

    expect(merged).toHaveLength(70)
    expect(merged[0]?.replicaId).toBe('r0')
  })
})

test('a Runner may report the deploys its machine accepts, and still no local path elsewhere', () => {
  const capabilities = {
    ...defaultRunnerCapabilities(),
    acceptedDeploys: [{ host: 'github.com', path: 'acme/task-scheduler', target: 'production' }]
  }

  expect(findForbiddenRunnerCapabilitiesPath(capabilities)).toBeUndefined()
  expect(findForbiddenRunnerCapabilitiesPath({ ...capabilities, harnesses: ['/home/someone/.codex'] })).toBe(
    'harnesses.0'
  )
})
