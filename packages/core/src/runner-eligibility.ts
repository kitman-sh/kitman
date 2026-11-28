import type { HarnessHoldReason, SkippedChoice } from './loop'
import type { AgentChoice } from './loop-layers'
import { DetectedHarnessIds, servesSelectedTeams, type Runner, type RunnerCapabilities } from './runner'
import type { RunnerExecutionRouting } from './runner-routing'

export const RunnerEligibilityReasonCodes = [
  'workspace_mismatch',
  'team_access_denied',
  'personal_owner_attribution_required',
  'personal_owner_team_access_denied',
  'agent_identity_authority_missing',
  'foreground_target_required',
  'foreground_target_mismatch',
  'foreground_target_not_personal',
  'runner_requirements_mismatch',
  'runner_replica_unavailable'
] as const

export type RunnerEligibilityReasonCode = (typeof RunnerEligibilityReasonCodes)[number]

export type RunnerSchedulingAuthority =
  | { readonly kind: 'direct_human'; readonly userId: string }
  | { readonly kind: 'durable_delegation'; readonly ownerUserId: string; readonly delegationId: string }
  | { readonly kind: 'agent'; readonly agentIdentityId: string }
  | { readonly kind: 'system' }

export interface RunnerEligibilityInput {
  readonly runner: Runner
  readonly workspaceId: string
  readonly teamId: string
  readonly schedulingAuthority: RunnerSchedulingAuthority
  readonly routing?: RunnerExecutionRouting
  readonly ownerHasTeamAccess: boolean
  readonly agentIdentityAuthorized: boolean
  readonly requirementsMatch: boolean
  readonly replicaReady: boolean
}

export interface RunnerEligibilityResult {
  readonly eligible: boolean
  readonly reasons: readonly RunnerEligibilityReasonCode[]
}

function authorityOwnerUserId(authority: RunnerSchedulingAuthority) {
  switch (authority.kind) {
    case 'direct_human':
      return authority.userId
    case 'durable_delegation':
      return authority.ownerUserId
    case 'agent':
    case 'system':
      return undefined
  }
}

/**
 * The only scope/authority predicate used by runner admission callers.
 * Inputs such as labels, claimed Team IDs, or runner metadata are
 * deliberately absent; callers must resolve them from trusted control-plane
 * state before invoking this function.
 */
export function evaluateRunnerEligibility(input: RunnerEligibilityInput): RunnerEligibilityResult {
  const reasons: RunnerEligibilityReasonCode[] = []
  const routing = input.routing ?? { mode: 'background' as const }

  if (input.runner.workspaceId !== input.workspaceId) reasons.push('workspace_mismatch')

  if (servesSelectedTeams(input.runner.ownership) && !input.runner.teamGrantIds.includes(input.teamId))
    reasons.push('team_access_denied')

  switch (input.runner.ownership.kind) {
    case 'workspace':
      break
    case 'team':
      if (input.runner.ownership.teamId !== input.teamId) reasons.push('team_access_denied')
      break
    case 'personal': {
      const ownerUserId = authorityOwnerUserId(input.schedulingAuthority)

      if (ownerUserId === undefined || ownerUserId !== input.runner.ownership.ownerUserId) {
        reasons.push('personal_owner_attribution_required')
      }

      if (!input.ownerHasTeamAccess) reasons.push('personal_owner_team_access_denied')
      break
    }
  }

  if (!input.agentIdentityAuthorized) reasons.push('agent_identity_authority_missing')

  if (routing.mode === 'foreground') {
    if (routing.targetPersonalRunnerId.length === 0) reasons.push('foreground_target_required')

    if (routing.targetPersonalRunnerId !== input.runner.id) reasons.push('foreground_target_mismatch')

    if (input.runner.ownership.kind !== 'personal') reasons.push('foreground_target_not_personal')
    const ownerUserId = authorityOwnerUserId(input.schedulingAuthority)

    if (ownerUserId === undefined || ownerUserId !== routing.requestedByUserId) {
      reasons.push('personal_owner_attribution_required')
    }
  }

  if (!input.requirementsMatch) reasons.push('runner_requirements_mismatch')

  if (!input.replicaReady) reasons.push('runner_replica_unavailable')

  return { eligible: reasons.length === 0, reasons }
}

/** A (harness, model) this Runner cannot run until `until`, or, with no `until`, that this Step passes over. */
export type RunnerHarnessHold = {
  readonly harness: string
  readonly model: string
  readonly reason: HarnessHoldReason
  readonly until?: string
}

/** The owner's choice while the Runner offers it, else the first offered of Pi, Claude Code and Codex. */
export function runnerDefaultHarness(harnesses: readonly string[], chosen: string | undefined): string | undefined {
  if (chosen !== undefined && harnesses.includes(chosen)) return chosen

  return DetectedHarnessIds.find(harness => harnesses.includes(harness))
}

/** The capabilities a Runner's claims read: what it reports, with Kitman's default Harness instead of its own. */
export function claimCapabilities(reported: RunnerCapabilities, preferredHarness: string | null): RunnerCapabilities {
  const { defaultHarness: _reported, ...capabilities } = reported

  const defaultHarness = runnerDefaultHarness(
    capabilities.harnesses,
    DetectedHarnessIds.find(harness => harness === preferredHarness)
  )

  return defaultHarness === undefined ? capabilities : { ...capabilities, defaultHarness }
}

/**
 * The first choice this Runner offers, with its Harness resolved, and the choices before it as skipped; undefined when
 * it offers none, so the Step is not this Runner's.
 */
export function offeredChoice(
  capabilities: Pick<RunnerCapabilities, 'harnesses' | 'defaultHarness'>,
  choices: readonly AgentChoice[],
  /** The Runner's live Harness Holds; a held choice is skipped. `model` is `''` for the Harness's own. */
  holds: readonly RunnerHarnessHold[] = []
):
  | { readonly choice: AgentChoice & { readonly harness: string }; readonly skipped: readonly SkippedChoice[] }
  | undefined {
  const skipped: SkippedChoice[] = []

  for (const choice of choices) {
    const harness = choice.harness ?? capabilities.defaultHarness

    if (harness === undefined || (choice.harness !== undefined && !capabilities.harnesses.includes(harness))) {
      skipped.push({ ...choice, reason: 'not_on_runner' })
      continue
    }

    const hold = holds.find(held => held.harness === harness && held.model === (choice.model ?? ''))

    if (hold === undefined) return { choice: { ...choice, harness }, skipped }
    skipped.push({
      ...choice,
      harness,
      reason: hold.reason,
      ...(hold.until === undefined ? undefined : { until: hold.until })
    })
  }

  return undefined
}

/**
 * Of `choices` a Runner offers none of now, the first that can be tried again and why it cannot yet; undefined when it
 * offers one now or none has a known end.
 */
export function firstHoldToEnd(
  capabilities: Pick<RunnerCapabilities, 'harnesses' | 'defaultHarness'>,
  choices: readonly AgentChoice[],
  holds: readonly RunnerHarnessHold[]
): { readonly reason: HarnessHoldReason; readonly until: string } | undefined {
  if (offeredChoice(capabilities, choices, holds) !== undefined) return undefined

  const ends = choices.flatMap(choice => {
    const harness = choice.harness ?? capabilities.defaultHarness

    if (harness === undefined || !capabilities.harnesses.includes(harness)) return []
    const held = holds.filter(hold => hold.harness === harness && hold.model === (choice.model ?? ''))

    const last = held
      .flatMap(({ reason, until }) => (until === undefined ? [] : [{ reason, until }]))
      .toSorted((a, b) => b.until.localeCompare(a.until))[0]

    return last === undefined || held.some(hold => hold.until === undefined) ? [] : [last]
  })

  return ends.toSorted((a, b) => a.until.localeCompare(b.until))[0]
}
