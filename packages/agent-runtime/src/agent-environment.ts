import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  findForbiddenAgentEnvironmentSecretPath,
  type AgentEnvironment,
  type AgentEnvironmentFragment,
  type AgentEnvironmentPolicy,
  type AgentEnvironmentSource,
  type AgentHarnessId,
  type AgentHarnessSetting,
  type AgentHookRequirement,
  type AgentMcpServerRequirement,
  type AgentPermissionRequirement,
  type AgentPluginRequirement,
  type AgentRuntimeConstraint,
  type AgentSandboxPolicyRequirement,
  type AgentSkillRequirement,
  type ProviderAuthRef,
  type RunnerSecretRef,
  type UserAgentPreferences
} from '@kitman/core'
import * as Data from 'effect/Data'

type AgentEnvironmentFragmentInput = {
  readonly source: AgentEnvironmentSource
  readonly fragment: AgentEnvironmentFragment
}

type ResolveAgentEnvironmentInput = {
  readonly harness: AgentHarnessId
  readonly fragments: readonly AgentEnvironmentFragmentInput[]
  readonly availableProviderAuthRefs?: readonly ProviderAuthRef[]
  readonly availableRunnerSecretRefs?: readonly RunnerSecretRef[]
}

export type SourceAttributedAgentEnvironmentFragment = AgentEnvironmentFragmentInput & {
  readonly sourceKind:
    | 'built_in'
    | 'personal_kit_default'
    | 'workspace_assignment'
    | 'team_default'
    | 'team_kit'
    | 'device_local'
    | 'step_attempt_override'
    | 'command_override'
  readonly workspaceId?: string
  readonly teamId?: string
  readonly harness?: AgentHarnessId
}

type ResolveAgentEnvironmentFromSourcesInput = {
  readonly harness?: AgentHarnessId
  readonly userId: string
  readonly userPreferences?: UserAgentPreferences
  readonly teamContext?: {
    readonly workspaceId: string
    readonly teamId?: string
    readonly teamIds?: readonly string[]
  }
  readonly fragments: readonly SourceAttributedAgentEnvironmentFragment[]
  readonly availableProviderAuthRefs?: readonly ProviderAuthRef[]
  readonly availableRunnerSecretRefs?: readonly RunnerSecretRef[]
}

type PolicyItem = { readonly policy: AgentEnvironmentPolicy }

type Resolved<T extends PolicyItem> = { readonly item: T; readonly source: AgentEnvironmentSource }

export class AgentEnvironmentResolutionError extends Data.TaggedError('AgentEnvironmentResolutionError')<{
  readonly issues: readonly string[]
}> {
  override get message() {
    return `AgentEnvironment resolution failed: ${this.issues.join('; ')}`
  }
}

type PendingHarnessSetting = { readonly item: AgentHarnessSetting; readonly source: AgentEnvironmentSource }

export function resolveAgentEnvironment(input: ResolveAgentEnvironmentInput): AgentEnvironment {
  const core = resolveAgentEnvironmentCore({
    harness: input.harness,
    fragments: input.fragments,
    ...availableCredentialReferences(input)
  })

  if (core.issues.length > 0) throw new AgentEnvironmentResolutionError({ issues: core.issues })

  return {
    harness: input.harness,
    skills: core.skills,
    plugins: core.plugins,
    mcpServers: core.mcpServers,
    harnessSettings: core.harnessSettings,
    providerAuthRefs: core.providerAuthRefs,
    runnerSecretRefs: core.runnerSecretRefs,
    permissions: core.permissions,
    hooks: core.hooks,
    runtimeConstraints: core.runtimeConstraints,
    sandboxPolicyRequirements: core.sandboxPolicyRequirements,
    warnings: []
  }
}

function availableCredentialReferences(input: {
  readonly availableProviderAuthRefs?: readonly ProviderAuthRef[]
  readonly availableRunnerSecretRefs?: readonly RunnerSecretRef[]
}) {
  return {
    ...(input.availableProviderAuthRefs === undefined
      ? undefined
      : { availableProviderAuthRefs: input.availableProviderAuthRefs }),
    ...(input.availableRunnerSecretRefs === undefined
      ? undefined
      : { availableRunnerSecretRefs: input.availableRunnerSecretRefs })
  }
}

type AgentEnvironmentCore = {
  readonly skills: Array<Resolved<AgentSkillRequirement>>
  readonly plugins: Array<Resolved<AgentPluginRequirement>>
  readonly mcpServers: Array<Resolved<AgentMcpServerRequirement>>
  readonly harnessSettings: Array<Resolved<AgentHarnessSetting>>
  readonly pendingHarnessSettings: Array<PendingHarnessSetting>
  readonly providerAuthRefs: Array<Resolved<ProviderAuthRef>>
  readonly runnerSecretRefs: Array<Resolved<RunnerSecretRef>>
  readonly permissions: Array<Resolved<AgentPermissionRequirement>>
  readonly hooks: Array<Resolved<AgentHookRequirement>>
  readonly runtimeConstraints: Array<Resolved<AgentRuntimeConstraint>>
  readonly sandboxPolicyRequirements: Array<Resolved<AgentSandboxPolicyRequirement>>
  readonly issues: string[]
}

function resolveAgentEnvironmentCore(input: {
  readonly harness: AgentHarnessId | undefined
  readonly fragments: readonly AgentEnvironmentFragmentInput[]
  readonly availableProviderAuthRefs?: readonly ProviderAuthRef[]
  readonly availableRunnerSecretRefs?: readonly RunnerSecretRef[]
}): AgentEnvironmentCore {
  const issues: string[] = []
  const skills: Array<Resolved<AgentSkillRequirement>> = []
  const plugins: Array<Resolved<AgentPluginRequirement>> = []
  const mcpServers: Array<Resolved<AgentMcpServerRequirement>> = []
  const harnessSettings: Array<Resolved<AgentHarnessSetting>> = []
  const pendingHarnessSettings: Array<PendingHarnessSetting> = []
  const providerAuthRefs: Array<Resolved<ProviderAuthRef>> = []
  const runnerSecretRefs: Array<Resolved<RunnerSecretRef>> = []
  const permissions: Array<Resolved<AgentPermissionRequirement>> = []
  const hooks: Array<Resolved<AgentHookRequirement>> = []
  const runtimeConstraints: Array<Resolved<AgentRuntimeConstraint>> = []
  const sandboxPolicyRequirements: Array<Resolved<AgentSandboxPolicyRequirement>> = []

  for (const entry of input.fragments) {
    const secretPath = findForbiddenAgentEnvironmentSecretPath(entry.fragment)

    if (secretPath !== undefined) {
      issues.push(
        `AgentEnvironment fragment from ${sourceLabel(entry.source)} contains forbidden secret-like value at ${secretPath}`
      )
      continue
    }

    mergeItems(skills, entry.fragment.skills ?? [], entry.source, item => item.name, 'skill', issues)
    mergeItems(plugins, entry.fragment.plugins ?? [], entry.source, item => item.name, 'plugin', issues)
    mergeItems(mcpServers, entry.fragment.mcpServers ?? [], entry.source, item => item.name, 'MCP server', issues)

    for (const setting of entry.fragment.harnessSettings ?? []) {
      const applied = input.harness === undefined ? false : setting.harness === input.harness
      const target = applied ? harnessSettings : pendingHarnessSettings
      mergeItems(target, [setting], entry.source, item => `${item.harness}:${item.key}`, 'harness setting', issues)
    }

    mergeItems(
      providerAuthRefs,
      entry.fragment.providerAuthRefs ?? [],
      entry.source,
      providerAuthRefKey,
      'ProviderAuthRef',
      issues
    )
    mergeItems(
      runnerSecretRefs,
      entry.fragment.runnerSecretRefs ?? [],
      entry.source,
      item => item.name,
      'RunnerSecretRef',
      issues
    )
    mergeItems(permissions, entry.fragment.permissions ?? [], entry.source, item => item.key, 'permission', issues)
    mergeItems(hooks, entry.fragment.hooks ?? [], entry.source, item => `${item.name}:${item.event}`, 'hook', issues)
    mergeItems(
      runtimeConstraints,
      entry.fragment.runtimeConstraints ?? [],
      entry.source,
      item => item.key,
      'runtime constraint',
      issues
    )
    mergeItems(
      sandboxPolicyRequirements,
      entry.fragment.sandboxPolicyRequirements ?? [],
      entry.source,
      item => item.key,
      'sandbox policy requirement',
      issues
    )
  }

  validateAvailableProviderAuthRefs(providerAuthRefs, input.availableProviderAuthRefs, issues)
  validateAvailableRunnerSecretRefs(runnerSecretRefs, input.availableRunnerSecretRefs, issues)

  return {
    skills,
    plugins,
    mcpServers,
    harnessSettings,
    pendingHarnessSettings,
    providerAuthRefs,
    runnerSecretRefs,
    permissions,
    hooks,
    runtimeConstraints,
    sandboxPolicyRequirements,
    issues
  }
}

export function resolveAgentEnvironmentFromSources(input: ResolveAgentEnvironmentFromSourcesInput): AgentEnvironment {
  const harness = input.harness ?? input.userPreferences?.defaultHarness ?? 'opencode'

  const selectedFragments = orderedSourceKinds.flatMap(sourceKind =>
    input.fragments.filter(
      entry =>
        entry.sourceKind === sourceKind &&
        fragmentMatchesHarness(entry, harness) &&
        fragmentMatchesTeamContext(entry, input.teamContext)
    )
  )

  const preferenceFragments = userPreferenceFragments(input.userId, input.userPreferences, harness)

  const resolveInput: ResolveAgentEnvironmentInput = {
    harness,
    fragments: [
      ...selectedFragments.filter(
        entry =>
          entry.sourceKind !== 'device_local' &&
          entry.sourceKind !== 'step_attempt_override' &&
          entry.sourceKind !== 'command_override'
      ),
      ...preferenceFragments,
      ...selectedFragments.filter(
        entry =>
          entry.sourceKind === 'device_local' ||
          entry.sourceKind === 'step_attempt_override' ||
          entry.sourceKind === 'command_override'
      )
    ],
    ...(input.availableProviderAuthRefs === undefined
      ? undefined
      : { availableProviderAuthRefs: input.availableProviderAuthRefs }),
    ...(input.availableRunnerSecretRefs === undefined
      ? undefined
      : { availableRunnerSecretRefs: input.availableRunnerSecretRefs })
  }

  return resolveAgentEnvironment(resolveInput)
}

const orderedSourceKinds: readonly SourceAttributedAgentEnvironmentFragment['sourceKind'][] = [
  'built_in',
  'personal_kit_default',
  'workspace_assignment',
  'team_default',
  'team_kit',
  'device_local',
  'step_attempt_override',
  'command_override'
]

function userPreferenceFragments(
  userId: string,
  preferences: UserAgentPreferences | undefined,
  harness: AgentHarnessId
): readonly AgentEnvironmentFragmentInput[] {
  const modelPreference = preferences?.modelPreferences?.find(item => item.harness === harness)

  return modelPreference === undefined
    ? []
    : [
        {
          source: { kind: 'user_preferences', userId },
          fragment: {
            harnessSettings: [{ harness, key: 'modelProfile', policy: 'recommended', value: modelPreference }]
          }
        }
      ]
}

function fragmentMatchesHarness(entry: SourceAttributedAgentEnvironmentFragment, harness: AgentHarnessId) {
  return entry.harness === undefined || entry.harness === harness
}

function fragmentMatchesTeamContext(
  entry: SourceAttributedAgentEnvironmentFragment,
  teamContext: ResolveAgentEnvironmentFromSourcesInput['teamContext']
) {
  if (teamContext === undefined) return true

  if (entry.workspaceId !== undefined && teamContext?.workspaceId !== entry.workspaceId) return false

  // A Team's Kits apply in its context and to its members.
  if (
    entry.teamId !== undefined &&
    teamContext.teamId !== entry.teamId &&
    !(teamContext.teamIds ?? []).includes(entry.teamId)
  )
    return false

  return true
}

function mergeItems<T extends PolicyItem>(
  target: Array<Resolved<T>>,
  items: readonly T[],
  source: AgentEnvironmentSource,
  keyOf: (item: T) => string,
  label: string,
  issues: string[]
) {
  for (const item of items) {
    const key = keyOf(item)
    const index = target.findIndex(candidate => keyOf(candidate.item) === key)

    if (index === -1) {
      target.push({ item, source })
      continue
    }

    const existing = target[index]

    if (existing === undefined) {
      target.push({ item, source })
      continue
    }

    if (
      existing.item.policy === 'required' &&
      item.policy === 'required' &&
      stableStringify(existing.item) !== stableStringify(item)
    ) {
      issues.push(
        `Conflicting required ${label} ${key} from ${sourceLabel(existing.source)} and ${sourceLabel(source)}`
      )
      continue
    }

    if (existing.item.policy === 'required' && item.policy === 'recommended') continue

    if (existing.item.policy === 'required' && item.policy === 'required') continue

    target[index] = { item, source }
  }
}

function validateAvailableProviderAuthRefs(
  resolved: readonly Resolved<ProviderAuthRef>[],
  available: readonly ProviderAuthRef[] | undefined,
  issues: string[]
) {
  if (available === undefined) return
  const keys = new Set(available.map(providerAuthRefKey))

  for (const ref of resolved) {
    if (ref.item.policy === 'required' && !keys.has(providerAuthRefKey(ref.item))) {
      issues.push(`Missing required ProviderAuthRef ${providerAuthRefKey(ref.item)} from ${sourceLabel(ref.source)}`)
    }
  }
}

function validateAvailableRunnerSecretRefs(
  resolved: readonly Resolved<RunnerSecretRef>[],
  available: readonly RunnerSecretRef[] | undefined,
  issues: string[]
) {
  if (available === undefined) return
  const names = new Set(available.map(item => item.name))

  for (const ref of resolved) {
    if (ref.item.policy === 'required' && !names.has(ref.item.name)) {
      issues.push(`Missing required RunnerSecretRef ${ref.item.name} from ${sourceLabel(ref.source)}`)
    }
  }
}

function providerAuthRefKey(ref: ProviderAuthRef) {
  if (ref.kind === 'existing_harness_login')
    return `${ref.provider}:existing_harness_login:${ref.accountHint ?? 'default'}`

  if (ref.kind === 'local_env') return `${ref.provider}:local_env:${ref.envName}`

  if (ref.kind === 'runner_secret') return `${ref.provider}:runner_secret:${ref.runnerSecretName}`

  return `${ref.provider}:managed_oauth:${ref.grantId ?? 'managed'}`
}

function sourceLabel(source: AgentEnvironmentSource) {
  if (source.label !== undefined) return source.label

  if (source.kind === 'workspace_kit' || source.kind === 'team_kit') return `${source.kind}:${source.kitId}`

  if (source.kind === 'team_default_kit') return `${source.kind}:${source.teamId}:${source.kitId}`

  if (source.kind === 'user_kit') return `${source.kind}:${source.userId}:${source.kitId}`

  if (source.kind === 'agent_sync_profile') return `${source.kind}:${source.profileId ?? source.userId}`

  if (source.kind === 'user_preferences') return `${source.kind}:${source.userId}`

  if (source.kind === 'step_attempt_override') return `${source.kind}:${source.stepAttemptId}`

  return source.kind
}

function stableStringify<ValueType>(value: ValueType) {
  return JSON.stringify(sortValue(value))
}

type StableJsonObject = { [field: string]: JsonValue }

function sortValue<ValueType>(value: ValueType): JsonValue {
  if (Array.isArray(value)) return value.map(sortValue)

  if (!RuntimeType.isObject(value) || value === null) return RuntimeType.toJsonValue(value)

  const result: StableJsonObject = {}

  for (const key of Object.keys(value).sort()) {
    result[key] = sortValue(Object.getOwnPropertyDescriptor(value, key)?.value)
  }

  return result
}
