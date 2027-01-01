import {
  agentNetworkAllowlist,
  environmentNetworkHosts,
  kitmanHostsWithPorts,
  openNetworkRunnerHosts,
  runnerAgentSandboxPolicy,
  toollessNetworkAllowlist,
  type AgentSandboxPolicy,
  type AgentStepWorkUnit,
  type RunnerExecutionBackend,
  type RunnerStepAttempt,
  type WorkUnitHeartbeatResult
} from '@kitman/core'
import { NetworkHost, PrivateNetworkHost } from '@kitman/core/network-host'
import * as Schema from 'effect/Schema'
import { repositoryClone } from './agent-step-executor'
import { harnessAdapter, harnessNetworkHosts } from './harness-adapters'
import type { WithPrivateHosts } from './repository-profile'
import { runnerPackageCacheEnvironment, workspacePackageCache } from './package-cache'

/** Where a Runner keeps what its Steps must not read. */
export type RunnerStatePaths = {
  /** Runs' checkouts, repository clones and scratch. */
  readonly workRoot: string
  readonly bundleCache: string
  readonly kitmanConfigDir: string
  /** The Runner's Kitman auth store, which holds its private key, wherever it is configured. */
  readonly authStore: string
  /** Home directories readable as toolchains: those on the Runner's `PATH` and its `kitman` install. */
  readonly toolchain?: readonly string[]
  /** Where the Runner keeps each Workspace's package cache, which its Steps and Verifications share. */
  readonly packageCache?: string
}

export const homeDirectories = (directories: readonly string[], home: string) =>
  directories.filter(dir => dir.startsWith(`${home}/`) && dir.length > home.length + 1)

/** The Runner's policy denying its state, with toolchains and `readAllowed` readable again; credential paths stay denied. */
export const runnerStateSandboxPolicy = (
  runner: RunnerStatePaths,
  readAllowed: readonly string[]
): AgentSandboxPolicy => ({
  ...runnerAgentSandboxPolicy(),
  readDeniedPaths: [
    ...new Set([
      ...runnerAgentSandboxPolicy().readDeniedPaths,
      runner.workRoot,
      runner.bundleCache,
      runner.kitmanConfigDir,
      runner.authStore
    ])
  ],
  readAllowedPaths: [
    ...new Set([...runnerAgentSandboxPolicy().readAllowedPaths, ...(runner.toolchain ?? []), ...readAllowed])
  ]
})

export const blockedHostNames = (work: { readonly blockedHosts?: readonly { readonly host: string }[] }) =>
  (work.blockedHosts ?? []).map(blocked => blocked.host)

const isNetworkHost = Schema.is(NetworkHost)

const isPrivateHost = Schema.is(PrivateNetworkHost)

/** What the Step may reach in `backend`. An Environment opens no network, whatever its Agent asks for. */
const agentStepNetwork = (
  work: AgentStepWorkUnit & WithPrivateHosts,
  apiUrl: string,
  blocked: readonly string[],
  backend: RunnerExecutionBackend
): Pick<AgentSandboxPolicy, 'network' | 'privateHosts' | 'runnerHosts'> => {
  const reached = {
    apiUrl,
    storageOrigin: work.storageOrigin,
    repoBindingHost: work.repoBinding?.host
  }

  const adapter = harnessAdapter(work.brief.harness)

  const providerHosts =
    backend === 'vm' && work.wayIn === 'subscription' && adapter?.subscription?.vmHosts !== undefined
      ? adapter.subscription.vmHosts
      : harnessNetworkHosts(adapter)

  if (work.brief.toolless === true) {
    const network = toollessNetworkAllowlist({ apiUrl, storageOrigin: work.storageOrigin, providerHosts, blocked })

    if (backend === 'vm')
      return {
        network: { hosts: network === 'open' ? [] : network.hosts.filter(isNetworkHost) },
        privateHosts: kitmanHostsWithPorts(reached).filter(isPrivateHost)
      }

    return { network }
  }

  if (backend === 'vm')
    return {
      network: {
        hosts: environmentNetworkHosts({
          ...reached,
          providerHosts,
          hosts: [
            ...(work.network === undefined || work.network === 'open' ? [] : work.network.hosts),
            ...(work.hosts ?? [])
          ],
          blocked
        })
      },
      // Kitman itself may be on a private network, as the other sandboxes let it be.
      privateHosts: [...kitmanHostsWithPorts(reached).filter(isPrivateHost), ...(work.privateHosts ?? [])]
    }

  return {
    network: agentNetworkAllowlist({
      ...reached,
      providerHosts,
      ...(work.network === undefined ? undefined : { agent: work.network }),
      ...(work.hosts === undefined ? undefined : { allowed: work.hosts }),
      blocked
    }),
    ...(work.network === 'open' ? { runnerHosts: openNetworkRunnerHosts(reached) } : undefined)
  }
}

/** Denies reading the Runner's state, but allows back the clone the Step's checkout is a worktree of. */
export const agentStepSandboxPolicy = (
  work: AgentStepWorkUnit & WithPrivateHosts,
  apiUrl: string,
  runner: RunnerStatePaths,
  backend: RunnerExecutionBackend
): AgentSandboxPolicy => {
  const blockedHosts = blockedHostNames(work)

  const packageCache =
    work.brief.toolless === true || runner.packageCache === undefined
      ? undefined
      : workspacePackageCache(runner.packageCache, work.workspaceId)

  const base = runnerStateSandboxPolicy(runner, [
    ...(work.brief.toolless === true || work.checkout === 'none' || work.repoBinding === undefined
      ? []
      : [repositoryClone(runner.workRoot, work.repoBinding.id)]),
    ...(packageCache === undefined ? [] : [packageCache])
  ])

  return {
    ...base,
    ...(packageCache === undefined
      ? undefined
      : {
          writablePaths: [...new Set([...base.writablePaths, packageCache])],
          environment: { ...base.environment, ...runnerPackageCacheEnvironment(packageCache) }
        }),
    ...agentStepNetwork(work, apiUrl, blockedHosts, backend),
    blockedHosts
  }
}

/** How long the Step's own `timeout` leaves its agent; a Step that declares none takes the backend's limit. */
export const agentStepExecutionLimit = (work: AgentStepWorkUnit, now: number) =>
  work.deadlineAt === undefined ? undefined : { executionTimeoutMs: Date.parse(work.deadlineAt) - now }

/**
 * Whether a heartbeat says the Step is out of time. A control plane that does not say leaves it to the deadline the Step
 * was claimed with.
 */
export const agentStepOutOfTime = ({
  settled,
  budgetSpent
}: Pick<WorkUnitHeartbeatResult, 'settled' | 'budgetSpent'>) => settled || budgetSpent !== false

/** A program's agent Step as herdr's StepAttempt; the Run names the herdr workspace, as a Task would. */
export function runnerStepAttemptFromAgentStep(work: AgentStepWorkUnit): RunnerStepAttempt {
  return {
    kind: 'step_attempt',
    attempt: {
      id: work.id,
      workspaceId: '',
      ...(work.teamId === undefined ? undefined : { teamId: work.teamId }),
      runId: work.runId,
      taskId: work.runId,
      stepKey: work.stepKey,
      sequence: 0,
      required: true,
      attempt: work.attempt,
      status: 'running',
      inputManifest: { manifestVersion: 1, assembledAt: work.lease.lastHeartbeatAt, entries: [] },
      execution: { metadata: {} },
      reviewEvidence: [],
      lease: {
        ownerId: work.lease.leaseOwnerId,
        runnerReplicaId: work.lease.runnerReplicaId,
        leaseId: work.lease.leaseId,
        fencingToken: work.lease.fencingToken,
        capacitySlot: work.lease.capacitySlot,
        expiresAt: work.lease.leaseExpiresAt,
        lastHeartbeatAt: work.lease.lastHeartbeatAt
      },
      createdAt: work.lease.lastHeartbeatAt,
      updatedAt: work.lease.lastHeartbeatAt
    },
    step: {
      title: work.stepKey,
      implementation: { kind: 'agent', taskIdRef: work.runId, agentId: work.id, runtimeKind: 'herdr' },
      inputSchemaRef: { kind: 'typebox_ref', name: 'WorkUnitInput' },
      outputSchemaRef: { kind: 'typebox_ref', name: 'WorkUnitOutput' },
      allowedCapabilities: [],
      retryPolicy: { maxAttempts: 1, backoff: 'none' },
      timeoutPolicy: { timeoutSeconds: 1_800 },
      metadata: {}
    }
  }
}
