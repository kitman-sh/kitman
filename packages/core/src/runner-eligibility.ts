import * as Schema from 'effect/Schema'
import type { PassOverReason, SkippedChoice } from './loop'
import type { AgentChoice } from './loop-layers'
import {
  claudeSubscriptionVariable,
  HarnessKeyVariables,
  HarnessKeyVariablesInDocker,
  HarnessUsageExhaustedPercent,
  PiKeyProviders,
  type HarnessUsageWindow,
  type HarnessWayIn,
  type RunnerHarnessUsageEntry,
  type RunSandbox
} from './execution-backend'
import {
  DetectedHarnessIds,
  HarnessesInVm,
  harnessRunsInVm,
  servesSelectedTeams,
  type HarnessProviders,
  type HarnessWaysIn,
  type Runner,
  type RunnerCapabilities,
  type RunnerRunSandboxes,
  type RunnerVmWork
} from './runner'
import type { PolicyLevel } from './policy'
import type { ProjectPlatform } from './project-platform'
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
  /** Which way in is held; absent holds both, as holds from before this or without a known way in do. */
  readonly wayIn?: HarnessWayIn | undefined
  readonly reason: PassOverReason
  readonly until?: string
}

/** The way in carried by a resolved `SignIn`, or `undefined` when it is unknown or refused. */
export const wayInOfSignIn = (signIn: SignIn | undefined): HarnessWayIn | undefined =>
  signIn === 'api_key' || signIn === 'subscription' ? signIn : undefined

/** Whether a Harness Hold applies to a Step using `wayIn`; a Hold without a known way in holds both. */
export const holdAppliesToWayIn = (hold: Pick<RunnerHarnessHold, 'wayIn'>, wayIn: HarnessWayIn | undefined): boolean =>
  hold.wayIn === undefined || wayIn === undefined || hold.wayIn === wayIn

/**
 * The way in a Step with `needs` would use for `harness` on `supply`, by the exact rule `login-own-runs` uses for a
 * claim; `undefined` when it is unknown or refused.
 */
export const stepWayIn = (supply: HarnessSupply, needs: StepNeeds, harness: string): HarnessWayIn | undefined =>
  wayInOfSignIn(harnessesThatCanRun(supply, needs).signIns?.get(harness))

/** The windows of a reading that have not passed their reset at `now`. */
export const liveUsageWindows = (windows: readonly HarnessUsageWindow[], now: Date): readonly HarnessUsageWindow[] =>
  windows.filter(window => window.resetsAt === undefined || Date.parse(window.resetsAt) > now.getTime())

/** Whether a reading's live windows at `now` are all strictly below the 95% cutoff. Unknown counts as left. */
export const windowsHaveUsageLeft = (windows: readonly HarnessUsageWindow[], now: Date): boolean =>
  liveUsageWindows(windows, now).every(window => window.usedPercent < HarnessUsageExhaustedPercent)

/**
 * Whether a Runner has usage left for `(harness, model)` with `wayIn` at `now`:
 * less than 95% used in every live window of its reading for that way in, and no live Harness Hold applying to it.
 * Unknown counts as having usage left.
 */
export const hasHarnessUsageLeft = (input: {
  readonly harness: string
  readonly model: string
  readonly wayIn: HarnessWayIn | undefined
  readonly readings: readonly RunnerHarnessUsageEntry[]
  readonly holds: readonly RunnerHarnessHold[]
  readonly now: Date
}): boolean => {
  const { harness, model, wayIn, readings, holds, now } = input

  if (
    holds.some(
      hold =>
        hold.harness === harness &&
        hold.model === model &&
        (hold.until === undefined || Date.parse(hold.until) > now.getTime()) &&
        holdAppliesToWayIn(hold, wayIn)
    )
  )
    return false

  if (wayIn === undefined) return true

  const reading = readings.find(entry => entry.harness === harness && entry.model === model && entry.wayIn === wayIn)

  return reading === undefined ? true : windowsHaveUsageLeft(reading.windows, now)
}

/** The owner's choice while the Runner offers it, else the first offered of Pi, Claude Code and Codex. */
export function runnerDefaultHarness(harnesses: readonly string[], chosen: string | undefined): string | undefined {
  if (chosen !== undefined && harnesses.includes(chosen)) return chosen

  return DetectedHarnessIds.find(harness => harnesses.includes(harness))
}

/** The capabilities a Runner's claims read: what it reports, with Kitman's default Harness instead of its own. */
export function claimCapabilities(
  reported: RunnerCapabilities,
  preferredHarness: string | null,
  disabledHarnesses?: readonly string[]
): RunnerCapabilities {
  const { defaultHarness: _reported, ...rest } = reported

  const disabled =
    disabledHarnesses === undefined || disabledHarnesses.length === 0 ? undefined : new Set(disabledHarnesses)

  const enabled = <Harness extends string>(harnesses: readonly Harness[]) =>
    disabled === undefined ? harnesses : harnesses.filter(harness => !disabled.has(harness))

  const { runSandboxes } = rest

  const capabilities =
    disabled === undefined
      ? rest
      : {
          ...rest,
          harnesses: enabled(rest.harnesses),
          ...(rest.toollessHarnesses === undefined
            ? undefined
            : { toollessHarnesses: enabled(rest.toollessHarnesses) }),
          ...(runSandboxes === undefined
            ? undefined
            : {
                runSandboxes: {
                  ...runSandboxes,
                  agents: Object.fromEntries(
                    Object.entries(runSandboxes.agents).map(([sandbox, harnesses]) => [sandbox, enabled(harnesses)])
                  )
                }
              })
        }

  const defaultHarness = runnerDefaultHarness(
    capabilities.harnesses,
    DetectedHarnessIds.find(harness => harness === preferredHarness)
  )

  return defaultHarness === undefined ? capabilities : { ...capabilities, defaultHarness }
}

const isRunnerModelDisabled = (
  harness: string,
  model: string | undefined,
  disabledModels: readonly string[] | undefined
): boolean => {
  if (model === undefined || disabledModels === undefined || disabledModels.length === 0) return false

  return disabledModels.includes(model) || disabledModels.includes(`${harness}/${model}`)
}

/** What signs a Runner's Harnesses in to `vm`, and whose subscription it is. */
export interface VmLogins {
  readonly waysIn: HarnessWaysIn
  /** The owner of a personal Runner, whose own Runs alone may use a subscription. */
  readonly ownerUserId?: string | undefined
  /**
   * The Harnesses Kitman has a Runner Login of its present owner for. A login's file outlives a change of owner, so a
   * subscription the Runner reports without one is nobody's to use.
   */
  readonly recorded: readonly string[]
  /** Its settings run its agents elsewhere, so only those of a Run started in `vm` sign in with these. */
  readonly onlyForVmRuns?: true
}

/** The `vmLogins` of a Runner that reports `capabilities`; none where its agents run elsewhere and it reports no ways in. */
export const vmLoginsOf = ({
  capabilities,
  inEnvironments,
  ownerUserId,
  recorded
}: Pick<VmLogins, 'ownerUserId' | 'recorded'> & {
  readonly capabilities: Pick<RunnerCapabilities, 'harnessWaysInVm'>
  readonly inEnvironments: readonly RunnerVmWork[]
}): Pick<HarnessSupply, 'vmLogins'> => {
  const { harnessWaysInVm: waysIn } = capabilities

  if (inEnvironments.includes('agents')) return { vmLogins: { waysIn: waysIn ?? {}, ownerUserId, recorded } }

  return waysIn === undefined ? {} : { vmLogins: { waysIn, ownerUserId, recorded, onlyForVmRuns: true } }
}

/** How a Harness would sign in for a Step; `refused` when only a login the Step may not use could. */
export type SignIn = HarnessWayIn | 'refused'

/** What a Runner has for a Step that signs in with an API key alone, as the policy at `level` has it. */
export interface KeyOnlySupply {
  readonly level: PolicyLevel
  /** For each Harness whose keys are one provider's each, the providers the Runner has one for. */
  readonly providers: ReadonlyMap<string, readonly string[]>
}

/** What of a Runner's capabilities decides which choices it can launch. */
export interface HarnessSupply {
  readonly harnesses: RunnerCapabilities['harnesses']
  readonly defaultHarness?: string | undefined
  /** Which of them start in `srt`, where the Runner reports it. */
  readonly harnessesInSrt?: readonly string[] | undefined
  /** Whether the Runner version supports fenced tool-less mode (no workspace writes + host-listed network). */
  readonly toollessMode?: boolean | undefined
  /** Harnesses whose adapter on this Runner supports tool-less execution; absent on older Runners. */
  readonly toollessHarnesses?: readonly string[] | undefined
  /** SandboxBackends reported by this Runner. */
  readonly sandboxBackends?: readonly string[] | undefined
  /** True when evaluating a Step that requires fenced tool-less mode (`ClassifierNeeds`). */
  readonly requiresToollessMode?: boolean | undefined
  readonly harnessProviders?: HarnessProviders | undefined
  /** Where the Runner runs a Run's work when a person chose it. */
  readonly runSandboxes?: RunnerRunSandboxes | undefined
  /** Set where its agents run in `vm`, or those of a Run started there do. */
  readonly vmLogins?: VmLogins | undefined
  /** The Harnesses an API key signs in outside `vm`, with the providers it has keys for; none where it reports none. */
  readonly harnessKeys?: HarnessProviders | undefined
  /** Set by `harnessesThatCanRun` for a Step that subscription logins are blocked for. */
  readonly keyOnly?: KeyOnlySupply | undefined
  /** How each Harness would sign in for the Step `harnessesThatCanRun` read it for; none where the Runner reports none. */
  readonly signIns?: ReadonlyMap<string, SignIn> | undefined
}

/** The Harness whose every model needs its provider's sign-in, also on a Runner that reports no providers. */
export const ProviderHarnessId = 'opencode'

/** A provider a choice needs its Harness to be signed in to. */
export const ProviderSignIn = Schema.Struct({ harness: Schema.String, provider: Schema.String })

export type ProviderSignIn = (typeof ProviderSignIn)['Type']

/** What a Runner lacks to launch a choice; `model` is one that names no provider where its Harness needs one. */
export type ChoiceLack =
  | { readonly kind: 'default_harness' }
  | { readonly kind: 'no_toolless_mode'; readonly harness?: string }
  | { readonly kind: 'harness'; readonly harness: string; readonly signIn?: ProviderSignIn }
  | { readonly kind: 'provider'; readonly signIn: ProviderSignIn }
  | { readonly kind: 'subscription'; readonly harness: string }
  | {
      readonly kind: 'api_key'
      readonly harness: string
      readonly provider?: string
      /** The highest level that blocks subscription logins. */
      readonly level: PolicyLevel
    }
  | { readonly kind: 'model'; readonly model: string }

const providerOfModel = (model: string) => {
  const slash = model.indexOf('/')

  return slash > 0 ? model.slice(0, slash) : undefined
}

/**
 * What the Runner lacks to launch the choice, its holds and disabled models aside; `launchesModel` and
 * `refusedSubscription` and `refusedWithoutKey` read the same in SQL.
 */
export function choiceLack(
  supply: HarnessSupply,
  choice: Pick<AgentChoice, 'harness' | 'model'>
): ChoiceLack | undefined {
  const harness = choice.harness ?? supply.defaultHarness

  if (supply.requiresToollessMode === true) {
    if (supply.toollessMode !== true || !hasHostEnforcingSandbox(supply.sandboxBackends))
      return harness === undefined ? { kind: 'no_toolless_mode' } : { kind: 'no_toolless_mode', harness }

    if (harness !== undefined && !hasToollessAdapter(harness, supply.toollessHarnesses))
      return { kind: 'no_toolless_mode', harness }
  }

  if (harness === undefined) return { kind: 'default_harness' }

  const model = choice.model ?? ''
  const provider = providerOfModel(model)
  const signIn = provider === undefined ? undefined : { harness, provider }

  if (choice.harness !== undefined && !supply.harnesses.includes(harness))
    return harness === ProviderHarnessId && signIn !== undefined
      ? { kind: 'harness', harness, signIn }
      : { kind: 'harness', harness }

  const { keyOnly } = supply

  if (supply.signIns?.get(harness) === 'refused')
    return keyOnly === undefined
      ? { kind: 'subscription', harness }
      : { kind: 'api_key', harness, level: keyOnly.level }

  if (provider !== undefined && keyOnly?.providers.get(harness)?.includes(provider) === false)
    return { kind: 'api_key', harness, provider, level: keyOnly.level }

  const reported = new Map(Object.entries(supply.harnessProviders ?? {})).get(harness)

  if (model === '' || (reported === undefined && harness !== ProviderHarnessId)) return undefined

  if (signIn === undefined) return harness === ProviderHarnessId ? { kind: 'model', model } : undefined

  return reported?.includes(signIn.provider) === true ? undefined : { kind: 'provider', signIn }
}

/**
 * The first choice this Runner offers, with its Harness resolved, and the choices before it as skipped; undefined when
 * it offers none, so the Step is not this Runner's.
 */
export function offeredChoice(
  capabilities: HarnessSupply,
  choices: readonly AgentChoice[],
  /** The Runner's live Harness Holds; a held choice is skipped. `model` is `''` for the Harness's own. */
  holds: readonly RunnerHarnessHold[] = [],
  disabledModels?: readonly string[]
):
  | { readonly choice: AgentChoice & { readonly harness: string }; readonly skipped: readonly SkippedChoice[] }
  | undefined {
  const skipped: SkippedChoice[] = []

  for (const choice of choices) {
    const harness = choice.harness ?? capabilities.defaultHarness
    const lack = choiceLack(capabilities, choice)

    if (lack !== undefined || harness === undefined || isRunnerModelDisabled(harness, choice.model, disabledModels)) {
      skipped.push({ ...choice, reason: lack?.kind === 'no_toolless_mode' ? 'no_toolless_mode' : 'not_on_runner' })
      continue
    }

    const wayIn = wayInOfSignIn(capabilities.signIns?.get(harness))

    const hold = holds.find(
      held => held.harness === harness && held.model === (choice.model ?? '') && holdAppliesToWayIn(held, wayIn)
    )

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

/** The Harnesses that can start an agent whose only tools are Kitman's: those with a `toolless` launch in agent-runtime. */
export const ToollessHarnessIds = ['claude', 'pi'] as const

/** SandboxBackends that enforce a host-listed network allowlist (unlike `host`, which enforces none). */
export const HostEnforcingSandboxBackends = ['srt', 'docker', 'vm'] as const

/** Whether any reported SandboxBackend enforces a host-listed network allowlist. */
export const hasHostEnforcingSandbox = (sandboxBackends: readonly string[] | undefined): boolean =>
  sandboxBackends !== undefined &&
  sandboxBackends.some(backend => HostEnforcingSandboxBackends.some(enforcing => enforcing === backend))

/** Whether `harness` has a tool-less adapter reported by a tool-less-mode-capable Runner. */
export const hasToollessAdapter = (harness: string, reported: readonly string[] | undefined): boolean =>
  ToollessHarnessIds.some(toolless => toolless === harness) && reported !== undefined && reported.includes(harness)

/** The Harnesses that cannot run in `srt` yet: Codex writes to ~/.codex, and Antigravity's login is in the OS keyring. */
export const harnessesUnsupportedInSrt: readonly string[] = ['codex', 'antigravity']

/** What a Step needs of the Harness it runs on. */
export interface StepNeeds {
  readonly toolless?: boolean
  /** Requires a Runner version reporting `toollessMode: true`, a tool-less adapter for the Harness, and a host-enforcing SandboxBackend. */
  readonly toollessMode?: boolean
  /** It runs in `srt` whatever its Runner's settings say, as a macOS project's does. */
  readonly srt?: boolean
  /** Its Run's own choice of where agents run, over what its Runner's settings say. */
  readonly sandbox?: RunSandbox
  /** Set where it signs in with its Runner's logins when that runs it in `vm`. */
  readonly login?: StepLogin | undefined
  /** Set where subscription logins are blocked for it, also its Runner's owner's own. */
  readonly keyOnly?: KeyOnlyLogin | undefined
}

/** A Step that signs in with an API key or is not launched. */
export interface KeyOnlyLogin {
  /** The highest level that blocks subscription logins. */
  readonly level: PolicyLevel
  /** The names of its Secrets: one that is a Harness's key goes before the Runner's. */
  readonly secrets: readonly string[]
  /** It runs in `docker` whatever its Runner's settings say, where its own Secrets alone sign it in. */
  readonly inDocker: boolean
}

/** What decides which of its Runner's logins a Step may use. */
export interface StepLogin {
  /** Who requested its Run, null for nobody. */
  readonly requestedByUserId: string | null
  /** The names of its Secrets: one that is a Harness's key goes before the Runner's logins. */
  readonly secrets: readonly string[]
}

/**
 * How an agent Step may sign in: with a key alone while `subscriptionsBlockedBy` names a level, and else, with its
 * Runner's logins, unless it never runs in `vm`. None for one that runs no agent.
 */
export const loginNeeds = (
  step: StepLogin & {
    readonly finishedWork: boolean
    readonly sandbox: string | null
    readonly subscriptionsBlockedBy: PolicyLevel | null
  }
): Pick<StepNeeds, 'login' | 'keyOnly'> => {
  if (step.finishedWork) return {}

  if (step.subscriptionsBlockedBy !== null)
    return {
      keyOnly: { level: step.subscriptionsBlockedBy, secrets: step.secrets, inDocker: step.sandbox === 'docker' }
    }

  return step.sandbox !== null || step.secrets.includes(claudeSubscriptionVariable)
    ? {}
    : { login: { requestedByUserId: step.requestedByUserId, secrets: step.secrets } }
}

const keysAmong = (secrets: readonly string[], harness: string, variables = HarnessKeyVariables) =>
  (variables.get(harness) ?? []).filter(name => secrets.includes(name))

const signInOf = (
  harness: string,
  { waysIn, ownerUserId, recorded }: VmLogins,
  { requestedByUserId, secrets }: StepLogin
): SignIn | undefined => {
  if (keysAmong(secrets, harness).length > 0) return 'api_key'

  const ways = new Map(Object.entries(waysIn)).get(harness) ?? []
  const own = ownerUserId !== undefined && requestedByUserId === ownerUserId && recorded.includes(harness)

  if (own && ways.includes('subscription')) return 'subscription'

  if (ways.includes('api_key')) return 'api_key'

  return ways.includes('subscription') ? 'refused' : undefined
}

/** Whether the Runner starts a Step with these needs in `vm`, on a Harness that runs there. */
const startsInVm = ({ vmLogins }: HarnessSupply, { srt, sandbox }: StepNeeds) =>
  srt !== true && (sandbox === undefined ? vmLogins !== undefined && vmLogins.onlyForVmRuns !== true : sandbox === 'vm')

/** How each Harness signs in with an API key alone, and the providers of those whose keys are one provider's each. */
const keySignIns = (
  supply: HarnessSupply,
  { level, secrets, inDocker }: KeyOnlyLogin,
  needs: StepNeeds
): Required<Pick<HarnessSupply, 'signIns' | 'keyOnly'>> => {
  const { defaultHarness, vmLogins, harnessKeys } = supply
  const harnesses = harnessesWhereChosen(supply, needs)
  const waysInVm = startsInVm(supply, needs) ? new Map(Object.entries(vmLogins?.waysIn ?? {})) : undefined
  const keys = new Map(Object.entries(harnessKeys ?? {}))
  const ownKeysOnly = inDocker && needs.srt !== true
  const signIns = new Map<string, SignIn>()
  const providers = new Map<string, readonly string[]>()

  for (const harness of new Set([...harnesses, ...(defaultHarness === undefined ? [] : [defaultHarness])])) {
    const brought = keysAmong(secrets, harness, ownKeysOnly ? HarnessKeyVariablesInDocker : HarnessKeyVariables)

    if (!ownKeysOnly && waysInVm !== undefined && HarnessesInVm.includes(harness)) {
      const keyed = brought.length > 0 || waysInVm.get(harness)?.includes('api_key') === true

      signIns.set(harness, keyed ? 'api_key' : 'refused')
      continue
    }

    const keyed = ownKeysOnly ? undefined : keys.get(harness)

    signIns.set(harness, brought.length === 0 && keyed === undefined ? 'refused' : 'api_key')

    const keyProviders = [
      ...(harness === 'pi' ? brought.flatMap(name => PiKeyProviders.get(name) ?? []) : []),
      ...(keyed ?? [])
    ]

    if (keyProviders.length > 0) providers.set(harness, keyProviders)
  }

  return { signIns, keyOnly: { level, providers } }
}

const signInsFor = (supply: HarnessSupply, needs: StepNeeds) => {
  const { vmLogins } = supply
  const { login } = needs

  return vmLogins === undefined || login === undefined || !startsInVm(supply, needs)
    ? undefined
    : new Map(
        HarnessesInVm.flatMap(harness => {
          const signIn = signInOf(harness, vmLogins, login)

          return signIn === undefined ? [] : [[harness, signIn] as const]
        })
      )
}

/** What a Step in a project of this platform needs: a macOS project's always runs in `srt`. */
export const projectNeeds = (platform: ProjectPlatform | null): StepNeeds => (platform === 'macos' ? { srt: true } : {})

/** A Judgement's brief runs with no tools but Kitman's. */
export const JudgementNeeds: StepNeeds = { toolless: true }

/** A classifier Step requires tool-less mode, a tool-less adapter for its Harness, and a host-enforcing SandboxBackend. */
export const ClassifierNeeds: StepNeeds = { toolless: true, toollessMode: true }

export const harnessMeets = (harness: string, needs: StepNeeds) =>
  ((needs.toolless !== true && needs.toollessMode !== true) ||
    ToollessHarnessIds.some(toolless => toolless === harness)) &&
  (needs.srt !== true || !harnessesUnsupportedInSrt.includes(harness)) &&
  (needs.sandbox !== 'vm' || (needs.srt !== true && harnessRunsInVm(harness)))

/** The choices whose Harness meets the Step's needs; one that names no Harness is left to the claiming Runner. */
export const choicesThatCanRun = <Choice extends AgentChoice>(choices: readonly Choice[], needs: StepNeeds) =>
  choices.filter(choice => choice.harness === undefined || harnessMeets(choice.harness, needs))

/** The Harnesses a Runner starts agents on where the Step's Run has them run; a macOS project's run in `srt` either way. */
const harnessesWhereChosen = ({ harnesses, runSandboxes }: HarnessSupply, { srt, sandbox }: StepNeeds) =>
  sandbox === undefined || (srt === true && sandbox === 'current') ? harnesses : (runSandboxes?.agents[sandbox] ?? [])

/**
 * A Runner's Harnesses as a Step with these needs sees them: those that can run it, with its default among them, or else
 * the first of them Kitman would default to.
 */
export function harnessesThatCanRun(capabilities: HarnessSupply, needs: StepNeeds): HarnessSupply {
  const { harnessProviders } = capabilities

  const { signIns, keyOnly } =
    needs.keyOnly === undefined
      ? { signIns: signInsFor(capabilities, needs), keyOnly: undefined }
      : keySignIns(capabilities, needs.keyOnly, needs)

  const startedInSrt = needs.srt === true ? capabilities.harnessesInSrt : undefined

  const toollessModeMissing =
    needs.toollessMode === true &&
    (capabilities.toollessMode !== true || !hasHostEnforcingSandbox(capabilities.sandboxBackends))

  const harnesses = toollessModeMissing
    ? []
    : harnessesWhereChosen(capabilities, needs).filter(
        harness =>
          harnessMeets(harness, needs) &&
          (needs.toollessMode !== true || hasToollessAdapter(harness, capabilities.toollessHarnesses)) &&
          (startedInSrt === undefined || startedInSrt.includes(harness))
      )

  const defaultHarness =
    needs.toolless === true || needs.toollessMode === true || needs.srt === true || needs.sandbox !== undefined
      ? runnerDefaultHarness(harnesses, capabilities.defaultHarness)
      : capabilities.defaultHarness

  return {
    harnesses,
    ...(defaultHarness === undefined ? undefined : { defaultHarness }),
    ...(harnessProviders === undefined ? undefined : { harnessProviders }),
    ...(signIns === undefined ? undefined : { signIns }),
    ...(keyOnly === undefined ? undefined : { keyOnly }),
    ...(needs.toollessMode === true
      ? {
          requiresToollessMode: true,
          ...(capabilities.toollessMode === undefined ? undefined : { toollessMode: capabilities.toollessMode }),
          ...(capabilities.toollessHarnesses === undefined
            ? undefined
            : { toollessHarnesses: capabilities.toollessHarnesses }),
          ...(capabilities.sandboxBackends === undefined
            ? undefined
            : { sandboxBackends: capabilities.sandboxBackends })
        }
      : undefined)
  }
}

/** An online Runner's effective supply for fleet-level choice ranking. */
export interface FleetRunnerSupply {
  readonly capabilities: HarnessSupply
  readonly holds?: readonly RunnerHarnessHold[] | undefined
  readonly disabledModels?: readonly string[] | undefined
}

/**
 * The lowest choice index (0-based) that at least one online Runner in `fleetRunners` can currently serve unheld,
 * or undefined when no Runner in the fleet can serve any choice.
 */
export function bestFleetChoiceIndex(
  fleetRunners: readonly FleetRunnerSupply[],
  choices: readonly AgentChoice[]
): number | undefined {
  let best: number | undefined

  for (const runner of fleetRunners) {
    const offered = offeredChoice(runner.capabilities, choices, runner.holds ?? [], runner.disabledModels)

    if (offered === undefined) continue
    const index = offered.skipped.length

    if (best === undefined || index < best) best = index
  }

  return best
}

/**
 * Whether this Runner's best unheld choice achieves the fleet-best choice index, preventing a less-capable Runner
 * from downgrading a Step while a higher-ranked Runner in the fleet is online and unheld.
 */
export function runnerCanClaimAtFleetBest(
  runnerCapabilities: HarnessSupply,
  runnerHolds: readonly RunnerHarnessHold[],
  fleetRunners: readonly FleetRunnerSupply[],
  choices: readonly AgentChoice[],
  disabledModels?: readonly string[]
): boolean {
  const own = offeredChoice(runnerCapabilities, choices, runnerHolds, disabledModels)

  if (own === undefined) return false

  const fleetBest = bestFleetChoiceIndex(fleetRunners, choices)

  return fleetBest === undefined || own.skipped.length <= fleetBest
}

/**
 * Of `choices` a Runner offers none of now, the first that can be tried again and why it cannot yet; undefined when it
 * offers one now or none has a known end.
 */
export function firstHoldToEnd(
  capabilities: HarnessSupply,
  choices: readonly AgentChoice[],
  holds: readonly RunnerHarnessHold[],
  disabledModels?: readonly string[]
): { readonly reason: PassOverReason; readonly until: string } | undefined {
  if (offeredChoice(capabilities, choices, holds, disabledModels) !== undefined) return undefined

  const ends = choices.flatMap(choice => {
    const harness = choice.harness ?? capabilities.defaultHarness

    if (
      harness === undefined ||
      choiceLack(capabilities, choice) !== undefined ||
      isRunnerModelDisabled(harness, choice.model, disabledModels)
    )
      return []
    const wayIn = wayInOfSignIn(capabilities.signIns?.get(harness))

    const held = holds.filter(
      hold => hold.harness === harness && hold.model === (choice.model ?? '') && holdAppliesToWayIn(hold, wayIn)
    )

    const last = held
      .flatMap(({ reason, until }) => (until === undefined ? [] : [{ reason, until }]))
      .toSorted((a, b) => b.until.localeCompare(a.until))[0]

    return last === undefined || held.some(hold => hold.until === undefined) ? [] : [last]
  })

  return ends.toSorted((a, b) => a.until.localeCompare(b.until))[0]
}
