import type { ResourceClass } from '@kitman/core/resource-class'
import type { AgentSandboxPolicy, ProjectPlatform, RunnerExecutionBackend, RunnerStepAttempt } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import type * as Effect from 'effect/Effect'

import type { AgentStepLaunch, AgentWorkspace, HerdrLoopStepExecutionResult, StepSteering } from './agent-step-attempt'
import type { SecretRefusal } from './secret-proxy'

export type CommandOutOfMemory = {
  readonly command: string
  /** What the Environment has. */
  readonly memoryMib: number
}

/** One claimed agent StepAttempt to run inside a SandboxBackend. */
export type AgentBackendRequest = {
  readonly runnerId: string
  /** A Runner other people's work can run on: its agents never run on `host`. */
  readonly sharedRunner: boolean
  /** The class the Step runs in, whose share of a contended CPU its processes get; `io` when left out. */
  readonly resourceClass?: ResourceClass
  /** Leased to `runnerId`. */
  readonly attempt: RunnerStepAttempt
  readonly workspace: AgentWorkspace & { readonly expectsPostgres?: boolean }
  readonly launch: AgentStepLaunch
  readonly sandbox: { readonly backend: RunnerExecutionBackend; readonly policy: AgentSandboxPolicy }
  /** The platform its project needs, as the base branch's Repository Profile states it. */
  readonly projectPlatform?: ProjectPlatform
  /** The hosts the checks its agent asks for may reach beyond the default: the git host, and those its Run is allowed. */
  readonly checkHosts: readonly string[]
  readonly steering?: StepSteering
  /** Whether the control plane has recorded the StepAttempt's Output. */
  readonly settled: Effect.Effect<boolean, Error>
  readonly signal?: AbortSignal
  readonly executionTimeoutMs?: number
  /**
   * Whether the Step is out of time, asked once `executionTimeoutMs` passes and then until it is: a Question only a
   * person may answer stops its clock. Without it, `executionTimeoutMs` alone ends the Step.
   */
  readonly outOfTime?: Effect.Effect<boolean, Error>
  /** Records a request the Step's proxy refused for carrying a reference, such as in its Transcript. */
  readonly recordRefusal?: (refusal: SecretRefusal) => Effect.Effect<void>
  /** The memory Kitman expects the Step to need, for the size of an Environment made for it. */
  readonly expectedMemoryMib?: number | undefined
  /** Records a command of the agent that was ended because its Environment ran out of memory; the Step goes on. */
  readonly recordOutOfMemory?: (ended: CommandOutOfMemory) => Effect.Effect<void>
  /** Called once the Harness reports its first status. */
  readonly launched?: Effect.Effect<void>
  /** The Step's Secrets deleted or replaced since they were delivered, whose references then stop working. */
  readonly revokedSecrets?: Effect.Effect<readonly string[], Error>
}

export type AgentBackendOutcome = HerdrLoopStepExecutionResult

/** A request the backend will not launch; nothing has run. */
export class AgentBackendRefusal extends Data.TaggedError('AgentBackendRefusal')<{
  readonly reason:
    | 'sandbox_unavailable'
    | 'sandbox_required'
    | 'sandbox_network_unsupported'
    | 'step_not_agent'
    | 'attempt_not_claimable'
    | 'lease_missing'
    | 'lease_owner_mismatch'
  readonly summary: string
}> {}

export interface AgentBackendValue {
  /** The SandboxBackends this backend enforces on this host. */
  readonly sandboxBackends: readonly RunnerExecutionBackend[]
  readonly execute: (request: AgentBackendRequest) => Effect.Effect<AgentBackendOutcome, AgentBackendRefusal>
}

export class AgentBackend extends Context.Service<AgentBackend, AgentBackendValue>()('AgentBackend') {}

/** What herdr enforces on any host; `srt` too where the host probe finds what it needs. */
export const herdrSandboxBackends: readonly RunnerExecutionBackend[] = ['host']

/** Refuses what no backend may run, and any SandboxBackend `enforceable` lacks. */
export const refuseAgentRequest = (
  request: AgentBackendRequest,
  enforceable: readonly RunnerExecutionBackend[]
): AgentBackendRefusal | undefined => {
  const { attempt } = request
  const backend = request.sandbox.backend

  if (!enforceable.includes(backend))
    return new AgentBackendRefusal({
      reason: 'sandbox_unavailable',
      summary: `\`${backend}\` is not available on this host.`
    })

  if (request.sharedRunner && backend === 'host')
    return new AgentBackendRefusal({
      reason: 'sandbox_required',
      summary: 'A shared Runner runs agents only in `srt` or `docker`, never on `host`.'
    })

  if ((backend === 'srt' || backend === 'vm') && request.sandbox.policy.network === 'open')
    return new AgentBackendRefusal({
      reason: 'sandbox_network_unsupported',
      summary: `The Agent opens the network, which \`${backend}\` cannot do; it needs \`docker\`.`
    })

  if (attempt.step.implementation.kind !== 'agent')
    return new AgentBackendRefusal({ reason: 'step_not_agent', summary: 'The request is not an agent Step.' })

  if (attempt.attempt.status !== 'waiting' && attempt.attempt.status !== 'running')
    return new AgentBackendRefusal({
      reason: 'attempt_not_claimable',
      summary: `StepAttempt ${attempt.attempt.id} is not claimable.`
    })

  if (attempt.attempt.lease === undefined)
    return new AgentBackendRefusal({
      reason: 'lease_missing',
      summary: `StepAttempt ${attempt.attempt.id} has no active lease.`
    })

  if (attempt.attempt.lease.ownerId !== request.runnerId)
    return new AgentBackendRefusal({
      reason: 'lease_owner_mismatch',
      summary: `StepAttempt ${attempt.attempt.id} is leased to another Runner.`
    })

  return undefined
}
