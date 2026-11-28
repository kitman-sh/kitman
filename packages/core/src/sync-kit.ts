import * as Schema from 'effect/Schema'
import type { JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'
import { createHash } from 'node:crypto'
import {
  AgentEnvironmentFragment,
  AgentMcpServerRequirement,
  AgentSkillRequirement,
  findForbiddenAgentEnvironmentSecretPath
} from './agent-environment'
import type { ProviderAuthRef } from './agent-environment'
import { Id } from './common'
import { redactDurableSurface } from './redaction'

const SyncKitVersion = 1 as const

const SyncKitGates = ['define', 'plan', 'build', 'verify', 'review', 'ship'] as const

const SyncKitStatuses = ['ready', 'blocked'] as const

const SyncKitContributionPolicies = ['recommended', 'required'] as const

const SyncKitSandboxBackends = ['host', 'srt', 'docker'] as const

const SyncKitReusePolicies = ['none', 'safe-cache', 'warm-workspace'] as const

const SyncKitActivationTypes = [
  'workspace_default',
  'team_default',
  'team_attachment',
  'personal_default',
  'harness'
] as const

const SafeRefPattern =
  '^(?!.*://)(?!.*(?:Bearer\\s))(?!.*(?:^|[\\s])(?:/|~|[A-Za-z]:\\\\))[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,239}$'

const SafeRef = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(240),
  Schema.isPattern(new RegExp(SafeRefPattern, 'u'))
)

const SafeText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))

const Sha256 = Schema.String.check(
  Schema.isMinLength(64),
  Schema.isMaxLength(64),
  Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))
)

const SyncKitPolicy = Schema.Literals(SyncKitContributionPolicies)

const SyncKitGate = Schema.Literals(SyncKitGates)

const SyncKitSandboxBackend = Schema.Literals(SyncKitSandboxBackends)

const SyncKitReusePolicy = Schema.Literals(SyncKitReusePolicies)

const SyncKitActivationType = Schema.Literals(SyncKitActivationTypes)

const SyncKitPinnedKitRef = Schema.Struct({
  kitId: Id,
  kitRef: SafeRef,
  version: SafeRef,
  sha256: Sha256,
  precedence: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(10000))),
  activationId: Schema.optionalKey(Id),
  activationType: Schema.optionalKey(SyncKitActivationType)
})

export const SyncKitSourceAttribution = Schema.Struct({
  kitRef: SafeRef,
  version: SafeRef,
  sha256: Sha256,
  activationId: Schema.optionalKey(Id),
  activationType: Schema.optionalKey(SyncKitActivationType),
  explanation: Schema.optionalKey(SafeText)
})

const SyncKitPinnedReference = Schema.Struct({ ref: SafeRef, sha256: Sha256, policy: SyncKitPolicy })

const SyncKitAttributedReference = Schema.Struct({
  ref: SafeRef,
  sha256: Sha256,
  policy: SyncKitPolicy,
  contributedBy: Schema.Array(SyncKitSourceAttribution).check(Schema.isMinLength(1), Schema.isMaxLength(20))
})

const SyncKitHarnessContribution = Schema.Struct({
  id: SafeRef,
  adapterRef: Schema.optionalKey(SafeRef),
  policy: SyncKitPolicy
})

export const SyncKitModelContribution = Schema.Struct({
  providerRef: SafeRef,
  modelRef: SafeRef,
  profileRef: Schema.optionalKey(SafeRef),
  reasoning: Schema.optionalKey(SafeRef),
  policy: SyncKitPolicy
})

const SyncKitSandboxContribution = Schema.Struct({
  allowedBackends: Schema.Array(SyncKitSandboxBackend).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  preferredBackend: Schema.optionalKey(SyncKitSandboxBackend),
  reusePolicy: SyncKitReusePolicy,
  policyRef: Schema.optionalKey(SyncKitPinnedReference),
  policy: SyncKitPolicy
})

const SyncKitKitContribution = Schema.Struct({
  gate: SyncKitGate,
  participant: Schema.optionalKey(SafeRef),
  explanation: Schema.optionalKey(SafeText),
  harness: Schema.optionalKey(SyncKitHarnessContribution),
  model: Schema.optionalKey(SyncKitModelContribution),
  skills: Schema.optionalKey(Schema.Array(AgentSkillRequirement).check(Schema.isMaxLength(50))),
  mcpServers: Schema.optionalKey(Schema.Array(AgentMcpServerRequirement).check(Schema.isMaxLength(50))),
  sandbox: Schema.optionalKey(SyncKitSandboxContribution),
  commandProfile: Schema.optionalKey(SyncKitPinnedReference),
  deliveryPolicy: Schema.optionalKey(SyncKitPinnedReference),
  agentEnvironment: Schema.optionalKey(AgentEnvironmentFragment)
})

export const SyncKitActiveKit = Schema.Struct({
  kit: Schema.Struct({
    kitId: Id,
    kitRef: SafeRef,
    version: Schema.optionalKey(SafeRef),
    sha256: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
    precedence: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(10000))
    )
  }),
  activation: Schema.optionalKey(
    Schema.Struct({ activationId: Schema.optionalKey(Id), activationType: Schema.optionalKey(SyncKitActivationType) })
  ),
  enabled: Schema.optionalKey(Schema.Boolean),
  lifecycleStatus: Schema.optionalKey(
    Schema.Union([Schema.Literal('active'), Schema.Literal('deprecated'), Schema.Literal('rejected')])
  ),
  compatibleHarnesses: Schema.optionalKey(Schema.Array(SafeRef).check(Schema.isMaxLength(20))),
  gates: Schema.Array(SyncKitKitContribution).check(Schema.isMaxLength(50))
})

const SyncKitAttributedItem = Schema.Struct({
  name: SafeRef,
  policy: SyncKitPolicy,
  sourceRef: Schema.optionalKey(SafeRef),
  contributedBy: Schema.Array(SyncKitSourceAttribution).check(Schema.isMinLength(1), Schema.isMaxLength(20))
})

const SyncKitHarnessBinding = Schema.Struct({
  id: SafeRef,
  adapterRef: Schema.optionalKey(SafeRef),
  policy: SyncKitPolicy,
  contributedBy: Schema.Array(SyncKitSourceAttribution).check(Schema.isMinLength(1), Schema.isMaxLength(20))
})

const SyncKitModelBinding = Schema.Struct({
  providerRef: SafeRef,
  modelRef: SafeRef,
  profileRef: Schema.optionalKey(SafeRef),
  reasoning: Schema.optionalKey(SafeRef),
  policy: SyncKitPolicy,
  contributedBy: Schema.Array(SyncKitSourceAttribution).check(Schema.isMinLength(1), Schema.isMaxLength(20))
})

const SyncKitSandboxBinding = Schema.Struct({
  allowedBackends: Schema.Array(SyncKitSandboxBackend).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
  preferredBackend: Schema.optionalKey(SyncKitSandboxBackend),
  reusePolicy: SyncKitReusePolicy,
  policy: SyncKitPolicy,
  policyRef: Schema.optionalKey(SyncKitPinnedReference),
  contributedBy: Schema.Array(SyncKitSourceAttribution).check(Schema.isMinLength(1), Schema.isMaxLength(20))
})

export const SyncKitGateBinding = Schema.Struct({
  gate: SyncKitGate,
  participant: Schema.optionalKey(SafeRef),
  harness: Schema.optionalKey(SyncKitHarnessBinding),
  model: Schema.optionalKey(SyncKitModelBinding),
  skills: Schema.Array(SyncKitAttributedItem).check(Schema.isMaxLength(50)),
  mcpServers: Schema.Array(SyncKitAttributedItem).check(Schema.isMaxLength(50)),
  harnessSettings: Schema.Array(SyncKitAttributedItem).check(Schema.isMaxLength(50)),
  providerAuthRefs: Schema.Array(SyncKitAttributedItem).check(Schema.isMaxLength(50)),
  runnerSecretRefs: Schema.Array(SyncKitAttributedItem).check(Schema.isMaxLength(50)),
  sandbox: Schema.optionalKey(SyncKitSandboxBinding),
  commandProfile: Schema.optionalKey(SyncKitAttributedReference),
  deliveryPolicy: Schema.optionalKey(SyncKitAttributedReference),
  kitRefs: Schema.Array(SyncKitPinnedKitRef).check(Schema.isMaxLength(20)),
  explanations: Schema.Array(SafeText).check(Schema.isMaxLength(50))
})

export const SyncKit = Schema.Struct({
  version: Schema.Literal(1),
  status: Schema.Literals(SyncKitStatuses),
  targetHarness: Schema.optionalKey(SafeRef),
  kitRefs: Schema.Array(SyncKitPinnedKitRef).check(Schema.isMaxLength(50)),
  bindings: Schema.Array(SyncKitGateBinding).check(Schema.isMaxLength(50)),
  blockers: Schema.Array(SafeText).check(Schema.isMaxLength(50)),
  warnings: Schema.Array(SafeText).check(Schema.isMaxLength(50)),
  syncKitHash: Sha256
})

type SyncKitPinnedKitRef = (typeof SyncKitPinnedKitRef)['Type']

type SyncKitPinnedReference = (typeof SyncKitPinnedReference)['Type']

type SyncKitAttributedReference = (typeof SyncKitAttributedReference)['Type']

type SyncKitHarnessContribution = (typeof SyncKitHarnessContribution)['Type']

export type SyncKitModelContribution = (typeof SyncKitModelContribution)['Type']

type SyncKitSandboxContribution = (typeof SyncKitSandboxContribution)['Type']

type SyncKitKitContribution = (typeof SyncKitKitContribution)['Type']

export type SyncKitActiveKit = (typeof SyncKitActiveKit)['Type']

export type SyncKitSourceAttribution = (typeof SyncKitSourceAttribution)['Type']

type SyncKitAttributedItem = (typeof SyncKitAttributedItem)['Type']

type SyncKitHarnessBinding = (typeof SyncKitHarnessBinding)['Type']

type SyncKitModelBinding = (typeof SyncKitModelBinding)['Type']

type SyncKitSandboxBinding = (typeof SyncKitSandboxBinding)['Type']

export type SyncKitGateBinding = (typeof SyncKitGateBinding)['Type']

export type SyncKit = (typeof SyncKit)['Type']

type SyncKitGate = (typeof SyncKitGates)[number]

type SyncKitContributionPolicy = (typeof SyncKitContributionPolicies)[number]

type SyncKitSandboxBackend = (typeof SyncKitSandboxBackends)[number]

type ResolveSyncKitInput = {
  readonly defaultHarness?: string
  readonly activeKits: readonly SyncKitActiveKit[]
}

type SyncKitHashInput = Pick<
  SyncKit,
  'version' | 'status' | 'targetHarness' | 'kitRefs' | 'bindings' | 'blockers' | 'warnings'
>

function syncKitHashFor(input: SyncKitHashInput): string {
  return createHash('sha256')
    .update(
      stableJson({
        version: input.version,
        status: input.status,
        ...(input.targetHarness === undefined ? undefined : { targetHarness: input.targetHarness }),
        kitRefs: input.kitRefs,
        bindings: input.bindings,
        blockers: input.blockers,
        warnings: input.warnings
      })
    )
    .digest('hex')
}

export function isSyncKitHashValid(syncKit: SyncKit): boolean {
  return syncKitHashFor(syncKit) === syncKit.syncKitHash
}

export function isSyncKitSafe<ValueType>(value: ValueType): boolean {
  const forbiddenPath = findForbiddenAgentEnvironmentSecretPath(value)

  return forbiddenPath === undefined && !containsUnsafeSyncKitText(value)
}

type Source = SyncKitSourceAttribution & { readonly kitId: string; readonly precedence: number }

type Candidate<T> = {
  readonly value: T
  readonly policy: SyncKitContributionPolicy
  readonly source: Source
  readonly sources: readonly Source[]
}

type MutableGate = {
  readonly gate: SyncKitGate
  readonly participant?: string
  harness?: Candidate<SyncKitHarnessContribution>
  model?: Candidate<SyncKitModelContribution>
  sandbox?: Candidate<SyncKitSandboxContribution>
  commandProfile?: Candidate<SyncKitPinnedReference>
  deliveryPolicy?: Candidate<SyncKitPinnedReference>
  readonly skills: Candidate<AgentSkillRequirement>[]
  readonly mcpServers: Candidate<AgentMcpServerRequirement>[]
  readonly harnessSettings: Candidate<NamedRequirement>[]
  readonly providerAuthRefs: Candidate<NamedRequirement>[]
  readonly runnerSecretRefs: Candidate<NamedRequirement>[]
  readonly explanations: string[]
  readonly kitRefs: SyncKitPinnedKitRef[]
}

const MaxDiagnostics = 50

const UnsafeText =
  /(?:https?:\/\/|ftp:\/\/|file:\/\/|Bearer\s|(?:sk-|ghp_|glpat-)|secret|token|password|(?:^|\s)(?:\/|~\/|[A-Za-z]:\\\\))/iu

const UnsafeReferenceText =
  /(?:https?:\/\/|ftp:\/\/|file:\/\/|Bearer\s|(?:sk-|ghp_|glpat-)|(?:^|\s)(?:\/|~\/|[A-Za-z]:\\\\))/iu

export function resolveSyncKit(input: ResolveSyncKitInput): SyncKit {
  const blockers: string[] = []
  const warnings: string[] = []
  const kitRefs: SyncKitPinnedKitRef[] = []
  const gates = new Map<string, MutableGate>()
  const orderedKits = [...input.activeKits].sort(compareActiveKits)

  for (const activeKit of orderedKits) {
    if (activeKit.enabled === false) continue

    if (
      input.defaultHarness !== undefined &&
      activeKit.compatibleHarnesses !== undefined &&
      !activeKit.compatibleHarnesses.includes(input.defaultHarness)
    ) {
      addDiagnostic(
        blockers,
        `sync_kit_incompatible_harness:${safeText(activeKit.kit.kitId)}:${safeRef(input.defaultHarness)}`
      )
    }

    const kitRef = pinKit(activeKit, blockers)

    if (kitRef === undefined) continue

    if (activeKit.lifecycleStatus === 'rejected') {
      addDiagnostic(blockers, `sync_kit_rejected:${kitRef.kitId}`)
      continue
    }

    if (activeKit.lifecycleStatus === 'deprecated') addDiagnostic(warnings, `sync_kit_deprecated:${kitRef.kitId}`)
    kitRefs.push(kitRef)

    const sourceBase: Source = {
      kitId: kitRef.kitId,
      kitRef: kitRef.kitRef,
      version: kitRef.version,
      sha256: kitRef.sha256,
      ...(kitRef.activationId === undefined ? undefined : { activationId: kitRef.activationId }),
      ...(kitRef.activationType === undefined ? undefined : { activationType: kitRef.activationType }),
      precedence: kitRef.precedence ?? 0
    }

    for (const contribution of [...activeKit.gates].sort(compareContributions)) {
      if (
        contribution.harness !== undefined &&
        activeKit.compatibleHarnesses !== undefined &&
        !activeKit.compatibleHarnesses.includes(contribution.harness.id)
      ) {
        addDiagnostic(blockers, `sync_kit_incompatible_harness:${kitRef.kitId}:${safeRef(contribution.harness.id)}`)
        continue
      }

      const key = gateKey(contribution.gate, contribution.participant)

      const gate = gates.get(key) ?? {
        gate: contribution.gate,
        ...(contribution.participant === undefined ? undefined : { participant: contribution.participant }),
        skills: [],
        mcpServers: [],
        harnessSettings: [],
        providerAuthRefs: [],
        runnerSecretRefs: [],
        explanations: [],
        kitRefs: []
      }

      gate.kitRefs.push(kitRef)

      if (contribution.explanation !== undefined) gate.explanations.push(safeText(contribution.explanation))

      const source: Source = {
        ...sourceBase,
        ...(contribution.explanation === undefined ? undefined : { explanation: safeText(contribution.explanation) })
      }

      const environmentPath =
        contribution.agentEnvironment === undefined
          ? undefined
          : findForbiddenAgentEnvironmentSecretPath(contribution.agentEnvironment)

      if (environmentPath !== undefined) {
        addDiagnostic(blockers, `sync_kit_unsafe_environment:${kitRef.kitId}:${environmentPath}`)
        continue
      }

      const commandProfile =
        contribution.commandProfile === undefined
          ? undefined
          : pinReference(contribution.commandProfile, kitRef.kitId, 'command', blockers)

      const deliveryPolicy =
        contribution.deliveryPolicy === undefined
          ? undefined
          : pinReference(contribution.deliveryPolicy, kitRef.kitId, 'delivery', blockers)

      const sandboxPolicyRef =
        contribution.sandbox?.policyRef === undefined
          ? undefined
          : pinReference(contribution.sandbox.policyRef, kitRef.kitId, 'sandbox', blockers)

      if (
        (contribution.commandProfile !== undefined && commandProfile === undefined) ||
        (contribution.deliveryPolicy !== undefined && deliveryPolicy === undefined) ||
        (contribution.sandbox?.policyRef !== undefined && sandboxPolicyRef === undefined)
      )
        continue

      const sandbox =
        contribution.sandbox === undefined
          ? undefined
          : {
              ...contribution.sandbox,
              ...(sandboxPolicyRef === undefined ? undefined : { policyRef: sandboxPolicyRef })
            }

      const items = [...(contribution.skills ?? []), ...(contribution.agentEnvironment?.skills ?? [])]

      for (const item of items) mergeItem(gate.skills, item, source, item.name, 'skill', blockers)
      const mcpServers = [...(contribution.mcpServers ?? []), ...(contribution.agentEnvironment?.mcpServers ?? [])]

      for (const item of mcpServers) mergeItem(gate.mcpServers, item, source, item.name, 'mcp', blockers)

      for (const item of contribution.agentEnvironment?.harnessSettings ?? [])
        mergeNamedItem(
          gate.harnessSettings,
          { name: `${item.harness}:${item.key}`, policy: item.policy },
          source,
          'harness_setting',
          blockers
        )

      for (const item of contribution.agentEnvironment?.providerAuthRefs ?? [])
        mergeNamedItem(
          gate.providerAuthRefs,
          { name: providerAuthName(item), policy: item.policy },
          source,
          'provider_auth_ref',
          blockers
        )

      for (const item of contribution.agentEnvironment?.runnerSecretRefs ?? [])
        mergeNamedItem(
          gate.runnerSecretRefs,
          { name: item.name, policy: item.policy },
          source,
          'runner_secret_ref',
          blockers
        )

      if (contribution.harness !== undefined)
        gate.harness = mergeChoice(gate.harness, contribution.harness, source, 'harness', key, blockers)

      if (contribution.model !== undefined)
        gate.model = mergeChoice(gate.model, contribution.model, source, 'model', key, blockers)

      if (sandbox !== undefined) gate.sandbox = mergeSandbox(gate.sandbox, sandbox, source, key, blockers)

      if (commandProfile !== undefined)
        gate.commandProfile = mergeChoice(gate.commandProfile, commandProfile, source, 'command', key, blockers)

      if (deliveryPolicy !== undefined)
        gate.deliveryPolicy = mergeChoice(gate.deliveryPolicy, deliveryPolicy, source, 'delivery', key, blockers)
      gates.set(key, gate)
    }
  }

  const blocked = blockers.length > 0
  const bindings = blocked ? [] : [...gates.values()].sort(compareGates).map(toBinding).slice(0, 50)
  const normalizedKitRefs = uniqueKitRefs(kitRefs)
  const normalizedBlockers = boundedDiagnostics(blockers)
  const normalizedWarnings = boundedDiagnostics(warnings)
  const targetHarness = input.defaultHarness === undefined ? undefined : safeRef(input.defaultHarness)

  const resolved = {
    version: SyncKitVersion,
    status: blocked ? ('blocked' as const) : ('ready' as const),
    ...(targetHarness === undefined ? undefined : { targetHarness }),
    kitRefs: normalizedKitRefs,
    bindings,
    blockers: normalizedBlockers,
    warnings: normalizedWarnings
  }

  const syncKitHash = syncKitHashFor(resolved)

  return { ...resolved, syncKitHash }
}

function pinKit(activeKit: SyncKitActiveKit, blockers: string[]): SyncKitPinnedKitRef | undefined {
  const kit = activeKit.kit
  const kitRef = safeRef(kit.kitRef)

  if (kitRef === 'redacted') {
    addDiagnostic(blockers, `sync_kit_invalid_ref:${safeText(kit.kitId)}`)

    return undefined
  }

  if (kit.version === undefined || kit.sha256 === undefined || !/^[a-f0-9]{64}$/iu.test(kit.sha256)) {
    addDiagnostic(blockers, `sync_kit_unpinned:${safeText(kit.kitId)}`)

    return undefined
  }

  const version = safeRef(kit.version)

  if (version === 'redacted') {
    addDiagnostic(blockers, `sync_kit_invalid_version:${safeText(kit.kitId)}`)

    return undefined
  }

  return {
    kitId: kit.kitId,
    kitRef,
    version,
    // SAFETY: lowercasing the validated digest yields the lowercase hex this field describes.
    sha256: kit.sha256.toLowerCase() as SyncKitPinnedKitRef['sha256'],
    ...(kit.precedence === undefined ? undefined : { precedence: kit.precedence }),
    ...(activeKit.activation?.activationId === undefined
      ? undefined
      : { activationId: activeKit.activation.activationId }),
    ...(activeKit.activation?.activationType === undefined
      ? undefined
      : { activationType: activeKit.activation.activationType })
  }
}

function pinReference(
  value: SyncKitPinnedReference,
  kitId: string,
  kind: 'command' | 'delivery' | 'sandbox',
  blockers: string[]
): SyncKitPinnedReference | undefined {
  const ref = safeRef(value.ref)

  if (ref === 'redacted') {
    addDiagnostic(blockers, `sync_kit_invalid_${kind}_ref:${safeText(kitId)}`)

    return undefined
  }

  if (!/^[a-f0-9]{64}$/iu.test(value.sha256)) {
    addDiagnostic(blockers, `sync_kit_invalid_${kind}_hash:${safeText(kitId)}`)

    return undefined
  }

  if (value.policy !== 'required' && value.policy !== 'recommended') {
    addDiagnostic(blockers, `sync_kit_invalid_${kind}_policy:${safeText(kitId)}`)

    return undefined
  }

  return {
    ref,
    // SAFETY: lowercasing the validated digest yields the lowercase hex this field describes.
    sha256: value.sha256.toLowerCase() as SyncKitPinnedReference['sha256'],
    policy: value.policy
  }
}

function kitPrecedence(activeKit: SyncKitActiveKit) {
  return activeKit.kit.precedence ?? 0
}

function compareActiveKits(left: SyncKitActiveKit, right: SyncKitActiveKit) {
  return (
    kitPrecedence(left) - kitPrecedence(right) ||
    left.kit.kitRef.localeCompare(right.kit.kitRef) ||
    left.kit.kitId.localeCompare(right.kit.kitId) ||
    (left.kit.version ?? '').localeCompare(right.kit.version ?? '') ||
    (left.kit.sha256 ?? '').localeCompare(right.kit.sha256 ?? '') ||
    (left.activation?.activationId ?? '').localeCompare(right.activation?.activationId ?? '')
  )
}

function compareContributions(left: SyncKitKitContribution, right: SyncKitKitContribution) {
  return (
    gateKey(left.gate, left.participant).localeCompare(gateKey(right.gate, right.participant)) ||
    stableJson(left).localeCompare(stableJson(right))
  )
}

function gateKey(gate: SyncKitGate, participant: string | undefined) {
  return `${gate}:${participant ?? ''}`
}

function sourceSummary(source: Source) {
  return `${source.kitRef}@${source.version}`
}

function mergeChoice<T>(
  current: Candidate<T> | undefined,
  value: T,
  source: Source,
  kind: string,
  key: string,
  blockers: string[]
): Candidate<T> {
  const candidate = { value, policy: policyOf(value), source, sources: [source] }

  if (current === undefined) return candidate

  if (stableJson(current.value) === stableJson(value)) {
    if (current.policy === candidate.policy) return { ...current, sources: [...current.sources, source] }

    return current.policy === 'required' ? current : candidate
  }

  if (current.policy === 'required' && candidate.policy === 'required') {
    addDiagnostic(
      blockers,
      `sync_kit_conflict:${kind}:${key}:${sourceSummary(current.source)}:${sourceSummary(source)}`
    )

    return current
  }

  if (current.policy === 'required') return current

  return candidate
}

function mergeSandbox(
  current: Candidate<SyncKitSandboxContribution> | undefined,
  value: SyncKitSandboxContribution,
  source: Source,
  key: string,
  blockers: string[]
): Candidate<SyncKitSandboxContribution> {
  const candidate = { value, policy: value.policy, source, sources: [source] }

  if (current === undefined) return candidate

  if (stableJson(current.value) === stableJson(value)) {
    if (current.policy === candidate.policy) return { ...current, sources: [...current.sources, source] }

    return current.policy === 'required' ? current : candidate
  }

  if (current.policy === 'required' && candidate.policy === 'recommended') return current

  if (current.policy === 'recommended' && candidate.policy === 'required') return candidate

  if (current.policy === 'recommended' && candidate.policy === 'recommended') return candidate

  const allowed = current.value.allowedBackends.filter(backend => value.allowedBackends.includes(backend))

  if (allowed.length === 0) {
    addDiagnostic(
      blockers,
      `sync_kit_conflict:sandbox:${key}:${sourceSummary(current.source)}:${sourceSummary(source)}`
    )

    return current
  }

  let preferred = allowed[0]

  if (current.value.preferredBackend !== undefined && allowed.includes(current.value.preferredBackend)) {
    preferred = current.value.preferredBackend
  } else if (value.preferredBackend !== undefined && allowed.includes(value.preferredBackend)) {
    preferred = value.preferredBackend
  }

  const merged: SyncKitSandboxContribution = {
    allowedBackends: allowed,
    ...(preferred === undefined ? undefined : { preferredBackend: preferred }),
    reusePolicy:
      current.value.reusePolicy === 'none' || value.reusePolicy === 'none' ? 'none' : current.value.reusePolicy,
    ...((current.value.policyRef ?? value.policyRef)
      ? { policyRef: current.value.policyRef ?? value.policyRef }
      : undefined),
    policy: 'required'
  }

  return {
    value: merged,
    policy: merged.policy,
    source: current.source,
    sources: [...current.sources, source]
  }
}

type NamedRequirement = { readonly name: string; readonly policy: SyncKitContributionPolicy }

function mergeItem<T extends { readonly name: string; readonly policy: SyncKitContributionPolicy }>(
  target: Candidate<T>[],
  value: T,
  source: Source,
  name: string,
  kind: string,
  blockers: string[]
) {
  const candidate = { value, policy: value.policy, source, sources: [source] }
  const index = target.findIndex(item => item.value.name === name)

  if (index < 0) {
    target.push(candidate)

    return
  }

  const current = target[index]

  if (current === undefined) throw new Error('Sync kit merge candidate disappeared')

  if (stableJson(current.value) === stableJson(value)) {
    if (current.policy === candidate.policy) target[index] = { ...current, sources: [...current.sources, source] }
    else target[index] = current.policy === 'required' ? current : candidate

    return
  }

  if (current.policy === 'required' && candidate.policy === 'required') {
    addDiagnostic(
      blockers,
      `sync_kit_conflict:${kind}:${name}:${sourceSummary(current.source)}:${sourceSummary(source)}`
    )

    return
  }

  if (current.policy === 'required') return
  target[index] = candidate
}

function mergeNamedItem(
  target: Candidate<NamedRequirement>[],
  value: NamedRequirement,
  source: Source,
  kind: string,
  blockers: string[]
) {
  mergeItem(target, value, source, value.name, kind, blockers)
}

function policyOf<ValueType>(value: ValueType): SyncKitContributionPolicy {
  if (
    RuntimeType.isObject(value) &&
    value !== null &&
    Object.getOwnPropertyDescriptor(value, 'policy')?.value === 'required'
  )
    return 'required'

  return 'recommended'
}

function toBinding(gate: MutableGate): SyncKitGateBinding {
  return {
    gate: gate.gate,
    ...(gate.participant === undefined ? undefined : { participant: gate.participant }),
    ...(gate.harness === undefined ? undefined : { harness: toHarnessBinding(gate.harness) }),
    ...(gate.model === undefined ? undefined : { model: toModelBinding(gate.model) }),
    skills: gate.skills
      .map(item => toAttributedItem(item))
      .sort(compareAttributedItems)
      .slice(0, 50),
    mcpServers: gate.mcpServers
      .map(item => toAttributedItem(item))
      .sort(compareAttributedItems)
      .slice(0, 50),
    harnessSettings: gate.harnessSettings
      .map(item => toAttributedItem(item))
      .sort(compareAttributedItems)
      .slice(0, 50),
    providerAuthRefs: gate.providerAuthRefs
      .map(item => toAttributedItem(item))
      .sort(compareAttributedItems)
      .slice(0, 50),
    runnerSecretRefs: gate.runnerSecretRefs
      .map(item => toAttributedItem(item))
      .sort(compareAttributedItems)
      .slice(0, 50),
    ...(gate.sandbox === undefined ? undefined : { sandbox: toSandboxBinding(gate.sandbox) }),
    ...(gate.commandProfile === undefined ? undefined : { commandProfile: toAttributedReference(gate.commandProfile) }),
    ...(gate.deliveryPolicy === undefined ? undefined : { deliveryPolicy: toAttributedReference(gate.deliveryPolicy) }),
    kitRefs: uniqueKitRefs(gate.kitRefs, 20),
    explanations: [...new Set(gate.explanations)].filter(Boolean).slice(0, 50).map(safeText).sort()
  }
}

function toHarnessBinding(candidate: Candidate<SyncKitHarnessContribution>): SyncKitHarnessBinding {
  return {
    id: candidate.value.id,
    ...(candidate.value.adapterRef === undefined ? undefined : { adapterRef: candidate.value.adapterRef }),
    policy: candidate.value.policy,
    contributedBy: sortedPublicSources(candidate.sources)
  }
}

function toModelBinding(candidate: Candidate<SyncKitModelContribution>): SyncKitModelBinding {
  return {
    providerRef: candidate.value.providerRef,
    modelRef: candidate.value.modelRef,
    ...(candidate.value.profileRef === undefined ? undefined : { profileRef: candidate.value.profileRef }),
    ...(candidate.value.reasoning === undefined ? undefined : { reasoning: candidate.value.reasoning }),
    policy: candidate.value.policy,
    contributedBy: sortedPublicSources(candidate.sources)
  }
}

function toSandboxBinding(candidate: Candidate<SyncKitSandboxContribution>): SyncKitSandboxBinding {
  return {
    allowedBackends: [...candidate.value.allowedBackends],
    ...(candidate.value.preferredBackend === undefined
      ? undefined
      : { preferredBackend: candidate.value.preferredBackend }),
    reusePolicy: candidate.value.reusePolicy,
    policy: candidate.value.policy,
    ...(candidate.value.policyRef === undefined ? undefined : { policyRef: candidate.value.policyRef }),
    contributedBy: sortedPublicSources(candidate.sources)
  }
}

function toAttributedReference(candidate: Candidate<SyncKitPinnedReference>): SyncKitAttributedReference {
  return {
    ...candidate.value,
    contributedBy: sortedPublicSources(candidate.sources)
  }
}

function toAttributedItem<T extends { readonly name: string; readonly policy: SyncKitContributionPolicy }>(
  candidate: Candidate<T>
): SyncKitAttributedItem {
  const sourceRef = sourceRefOf(candidate.value)

  return {
    name: safeRef(candidate.value.name),
    policy: candidate.value.policy,
    ...(sourceRef === undefined ? undefined : { sourceRef }),
    contributedBy: sortedPublicSources(candidate.sources)
  }
}

function compareAttributedItems(left: SyncKitAttributedItem, right: SyncKitAttributedItem) {
  return left.name.localeCompare(right.name) || left.policy.localeCompare(right.policy)
}

function sourceSortKey(source: Source) {
  return `${source.kitRef}\u0000${source.version}\u0000${source.sha256}\u0000${source.activationId ?? ''}\u0000${source.activationType ?? ''}`
}

function sortedPublicSources(sources: readonly Source[]): SyncKitSourceAttribution[] {
  return [...sources]
    .sort((left, right) => sourceSortKey(left).localeCompare(sourceSortKey(right)))
    .map(publicSource)
    .slice(0, 20)
}

function sourceRefOf<ValueType>(value: ValueType): string | undefined {
  if (!RuntimeType.isObject(value) || value === null) return undefined
  const source = Object.getOwnPropertyDescriptor(value, 'source')?.value

  if (!RuntimeType.isObject(source) || source === null) return undefined
  const kind = Object.getOwnPropertyDescriptor(source, 'kind')?.value

  if (kind === 'skills_sh') {
    const slug = Object.getOwnPropertyDescriptor(source, 'slug')?.value
    const version = Object.getOwnPropertyDescriptor(source, 'version')?.value

    return RuntimeType.isString(slug)
      ? safeRef(`skills_sh:${slug}${RuntimeType.isString(version) ? `@${version}` : ''}`)
      : undefined
  }

  if (kind === 'kitman') {
    const skillId = Object.getOwnPropertyDescriptor(source, 'skillId')?.value
    const name = Object.getOwnPropertyDescriptor(source, 'name')?.value

    if (RuntimeType.isString(skillId)) return safeRef(`kitman:${skillId}`)

    if (RuntimeType.isString(name)) return safeRef(`kitman:${name}`)

    return undefined
  }

  if (kind === 'package') {
    const packageName = Object.getOwnPropertyDescriptor(source, 'packageName')?.value
    const version = Object.getOwnPropertyDescriptor(source, 'version')?.value

    return RuntimeType.isString(packageName) && RuntimeType.isString(version)
      ? safeRef(`package:${packageName}@${version}`)
      : undefined
  }

  if (kind === 'git') {
    const ref = Object.getOwnPropertyDescriptor(source, 'ref')?.value
    const sha256 = Object.getOwnPropertyDescriptor(source, 'sha256')?.value

    return RuntimeType.isString(ref) && RuntimeType.isString(sha256) ? safeRef(`git:${ref}:${sha256}`) : undefined
  }

  if (kind === 'url') {
    const sha256 = Object.getOwnPropertyDescriptor(source, 'sha256')?.value

    return RuntimeType.isString(sha256) ? safeRef(`url:${sha256}`) : undefined
  }

  if (kind === 'local_path') return 'local_path'

  return undefined
}

function providerAuthName(ref: ProviderAuthRef) {
  if (ref.kind === 'local_env') return `${ref.provider}:local_env:${ref.envName}`

  if (ref.kind === 'runner_secret') return `${ref.provider}:runner_secret:${ref.runnerSecretName}`

  if (ref.kind === 'managed_oauth') return `${ref.provider}:managed_oauth:${ref.grantId ?? 'managed'}`

  return `${ref.provider}:existing_harness_login:${ref.accountHint ?? 'default'}`
}

function publicSource(source: Source): SyncKitSourceAttribution {
  return {
    kitRef: source.kitRef,
    version: source.version,
    sha256: source.sha256,
    ...(source.activationId === undefined ? undefined : { activationId: source.activationId }),
    ...(source.activationType === undefined ? undefined : { activationType: source.activationType }),
    ...(source.explanation === undefined ? undefined : { explanation: source.explanation })
  }
}

function uniqueKitRefs(refs: readonly SyncKitPinnedKitRef[], limit = 50) {
  const seen = new Set<string>()

  return [...refs]
    .filter(ref => {
      const key = `${ref.kitId}:${ref.version}:${ref.sha256}:${ref.activationId ?? ''}:${ref.activationType ?? ''}`

      if (seen.has(key)) return false
      seen.add(key)

      return true
    })
    .sort(comparePinnedKitRefs)
    .slice(0, limit)
}

function comparePinnedKitRefs(left: SyncKitPinnedKitRef, right: SyncKitPinnedKitRef) {
  return (
    left.kitId.localeCompare(right.kitId) ||
    left.kitRef.localeCompare(right.kitRef) ||
    left.version.localeCompare(right.version) ||
    left.sha256.localeCompare(right.sha256) ||
    (left.activationId ?? '').localeCompare(right.activationId ?? '') ||
    (left.activationType ?? '').localeCompare(right.activationType ?? '')
  )
}

function compareGates(left: MutableGate, right: MutableGate) {
  return `${left.gate}:${left.participant ?? ''}`.localeCompare(`${right.gate}:${right.participant ?? ''}`)
}

const SyncKitReferenceKeys = new Set([
  'kitId',
  'kitRef',
  'version',
  'sha256',
  'activationId',
  'activationType',
  'targetHarness',
  'id',
  'adapterRef',
  'providerRef',
  'modelRef',
  'profileRef',
  'ref',
  'sourceRef',
  'name',
  'provider',
  'envName',
  'runnerSecretName',
  'grantId',
  'accountHint',
  'syncKitHash'
])

function containsUnsafeSyncKitText<ValueType>(value: ValueType, path: readonly string[] = []): boolean {
  if (RuntimeType.isString(value)) {
    const pattern = SyncKitReferenceKeys.has(path[path.length - 1] ?? '') ? UnsafeReferenceText : UnsafeText

    return pattern.test(value)
  }

  if (Array.isArray(value))
    return value.some((item, index) => containsUnsafeSyncKitText(item, [...path, String(index)]))

  if (!RuntimeType.isObject(value) || value === null) return false

  return Object.entries(value).some(([key, item]) => containsUnsafeSyncKitText(item, [...path, key]))
}

function safeText(value: string): string {
  const redacted = redactDurableSurface(value, 'sync-kit', { leavesKitman: true }).value

  if (!RuntimeType.isString(redacted)) return '[REDACTED]'
  const text = redacted.trim()

  if (!text || UnsafeText.test(text)) return '[REDACTED]'

  return text.slice(0, 240)
}

function safeRef(value: string): string {
  const redacted = redactDurableSurface(value, 'sync-kit', { leavesKitman: true }).value

  if (!RuntimeType.isString(redacted)) return 'redacted'
  const text = redacted.trim()

  return text.length > 0 && !UnsafeReferenceText.test(text) && new RegExp(SafeRefPattern, 'u').test(text)
    ? text
    : 'redacted'
}

function addDiagnostic(target: string[], value: string) {
  const safe = safeText(value)

  if (safe !== '[REDACTED]' && !target.includes(safe)) target.push(safe)
}

function boundedDiagnostics(values: readonly string[]) {
  return [...new Set(values.map(safeText))].filter(value => value !== '[REDACTED]').slice(0, MaxDiagnostics)
}

function stableJson<ValueType>(value: ValueType): string {
  return JSON.stringify(sortValue(value))
}

function sortValue<ValueType>(value: ValueType): JsonValue {
  if (Array.isArray(value)) return value.map(sortValue)

  if (!RuntimeType.isObject(value) || value === null) return RuntimeType.toJsonValue(value)
  const result: { [field: string]: JsonValue } = {}

  for (const key of Object.keys(value).sort())
    result[key] = sortValue(Object.getOwnPropertyDescriptor(value, key)?.value)

  return result
}
