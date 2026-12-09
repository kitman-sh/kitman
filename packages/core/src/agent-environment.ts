import * as Schema from 'effect/Schema'
import * as RuntimeType from './runtime-type'
import { Id } from './common'

export const AgentHarnessIds = ['opencode', 'claude-code', 'codex', 'pi'] as const

export const AgentEnvironmentPolicy = Schema.Union([Schema.Literal('recommended'), Schema.Literal('required')])

export const AgentHarnessId = Schema.Union([
  Schema.Literal('opencode'),
  Schema.Literal('claude-code'),
  Schema.Literal('codex'),
  Schema.Literal('pi')
])

const Sha256 = Schema.String.check(Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u')))

/** A relative path that stays inside its directory. */
export const relativePathPattern = '^(?!/)(?!.*\\\\)(?!.*//)(?!.*(?:^|/)\\.\\.?($|/)).+$'

export const skillNamePattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'

const SourcePath = Schema.String.check(Schema.isMinLength(1), Schema.isPattern(new RegExp(relativePathPattern, 'u')))

export const SkillSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('skills_sh'),
    slug: Schema.String.check(Schema.isMinLength(1)),
    version: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('kitman'),
    skillId: Schema.optionalKey(Id),
    name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
    contentMarkdown: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
    /** The skill directory's other files, by path relative to it. */
    files: Schema.optionalKey(Schema.Record(SourcePath, Schema.String))
  }),
  Schema.Struct({
    kind: Schema.Literal('git'),
    url: Schema.String.check(Schema.isMinLength(1)),
    ref: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
    path: Schema.optionalKey(SourcePath),
    sha256: Schema.optionalKey(Sha256)
  }),
  Schema.Struct({
    kind: Schema.Literal('package'),
    packageName: Schema.String.check(Schema.isMinLength(1)),
    version: Schema.String.check(Schema.isMinLength(1)),
    path: Schema.optionalKey(SourcePath),
    sha256: Schema.optionalKey(Sha256)
  }),
  Schema.Struct({ kind: Schema.Literal('url'), url: Schema.String.check(Schema.isMinLength(1)), sha256: Sha256 }),
  Schema.Struct({ kind: Schema.Literal('local_path'), path: Schema.String.check(Schema.isMinLength(1)) })
])

const PluginSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('package'),
    packageName: Schema.String.check(Schema.isMinLength(1)),
    version: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('git'),
    url: Schema.String.check(Schema.isMinLength(1)),
    ref: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('url'),
    url: Schema.String.check(Schema.isMinLength(1)),
    sha256: Schema.String.check(Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u')))
  }),
  Schema.Struct({ kind: Schema.Literal('local_path'), path: Schema.String.check(Schema.isMinLength(1)) })
])

const McpServerTransport = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('stdio'),
    command: Schema.String.check(Schema.isMinLength(1)),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
  }),
  Schema.Struct({
    kind: Schema.Literal('streamable_http'),
    url: Schema.String.check(Schema.isMinLength(1)),
    headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
  })
])

export const ProviderAuthRef = Schema.Union([
  Schema.Struct({
    provider: Schema.String.check(Schema.isMinLength(1)),
    policy: AgentEnvironmentPolicy,
    kind: Schema.Literal('existing_harness_login'),
    accountHint: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    provider: Schema.String.check(Schema.isMinLength(1)),
    policy: AgentEnvironmentPolicy,
    kind: Schema.Literal('local_env'),
    envName: Schema.String.check(Schema.isMinLength(1))
  }),
  Schema.Struct({
    provider: Schema.String.check(Schema.isMinLength(1)),
    policy: AgentEnvironmentPolicy,
    kind: Schema.Literal('runner_secret'),
    runnerSecretName: Schema.String.check(Schema.isMinLength(1))
  }),
  Schema.Struct({
    provider: Schema.String.check(Schema.isMinLength(1)),
    policy: AgentEnvironmentPolicy,
    kind: Schema.Literal('managed_oauth'),
    grantId: Schema.optionalKey(Id)
  })
])

const RunnerSecretSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('env'), envName: Schema.String.check(Schema.isMinLength(1)) }),
  Schema.Struct({ kind: Schema.Literal('file'), pathRef: Schema.String.check(Schema.isMinLength(1)) }),
  Schema.Struct({ kind: Schema.Literal('exec'), commandRef: Schema.String.check(Schema.isMinLength(1)) })
])

export const RunnerSecretRef = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)),
  policy: AgentEnvironmentPolicy,
  source: RunnerSecretSource,
  capabilities: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1))))
})

const Patterns = Schema.Array(Schema.String.check(Schema.isMinLength(1)))

export const AgentSkillRequirement = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)),
  policy: AgentEnvironmentPolicy,
  source: SkillSource,
  /**
   * The repositories the skill fits: one with a matching direct dependency in its npm, Go, Cargo or Python manifests, or a
   * matching file, under the RepoBinding's path prefix when it has one. Globs, such as `@effect/*` or `**\/*.tf`; a
   * `npm:`, `golang:`, `cargo:` or `pypi:` dependency pattern matches only in that ecosystem.
   */
  appliesTo: Schema.optionalKey(
    Schema.Struct({ dependencies: Schema.optionalKey(Patterns), files: Schema.optionalKey(Patterns) })
  )
})

export const AgentPluginRequirement = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)),
  policy: AgentEnvironmentPolicy,
  sources: Schema.NonEmptyArray(PluginSource)
})

export const AgentMcpServerRequirement = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)),
  policy: AgentEnvironmentPolicy,
  transport: McpServerTransport
})

export const AgentHarnessSetting = Schema.Struct({
  harness: AgentHarnessId,
  key: Schema.String.check(Schema.isMinLength(1)),
  policy: AgentEnvironmentPolicy,
  value: Schema.Unknown
})

export const AgentRuntimeConstraint = Schema.Struct({
  key: Schema.String.check(Schema.isMinLength(1)),
  policy: AgentEnvironmentPolicy,
  value: Schema.Unknown
})

export const AgentPermissionRequirement = Schema.Struct({
  key: Schema.String.check(Schema.isMinLength(1)),
  policy: AgentEnvironmentPolicy,
  value: Schema.Unknown
})

export const AgentHookRequirement = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)),
  event: Schema.String.check(Schema.isMinLength(1)),
  policy: AgentEnvironmentPolicy,
  command: Schema.String.check(Schema.isMinLength(1)),
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  timeoutMs: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(1)))
})

export const AgentSandboxPolicyRequirement = Schema.Struct({
  key: Schema.String.check(Schema.isMinLength(1)),
  policy: AgentEnvironmentPolicy,
  value: Schema.Unknown
})

export const AgentEnvironmentFragment = Schema.Struct({
  skills: Schema.optionalKey(Schema.Array(AgentSkillRequirement)),
  plugins: Schema.optionalKey(Schema.Array(AgentPluginRequirement)),
  mcpServers: Schema.optionalKey(Schema.Array(AgentMcpServerRequirement)),
  harnessSettings: Schema.optionalKey(Schema.Array(AgentHarnessSetting)),
  providerAuthRefs: Schema.optionalKey(Schema.Array(ProviderAuthRef)),
  runnerSecretRefs: Schema.optionalKey(Schema.Array(RunnerSecretRef)),
  permissions: Schema.optionalKey(Schema.Array(AgentPermissionRequirement)),
  hooks: Schema.optionalKey(Schema.Array(AgentHookRequirement)),
  runtimeConstraints: Schema.optionalKey(Schema.Array(AgentRuntimeConstraint)),
  sandboxPolicyRequirements: Schema.optionalKey(Schema.Array(AgentSandboxPolicyRequirement))
})

export const AgentModelPreference = Schema.Struct({
  harness: AgentHarnessId,
  profileRef: Schema.String.check(Schema.isMinLength(1)),
  provider: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  model: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export const UserAgentPreferences = Schema.Struct({
  userId: Schema.optionalKey(Id),
  defaultHarness: Schema.optionalKey(AgentHarnessId),
  modelPreferences: Schema.optionalKey(Schema.Array(AgentModelPreference))
})

const AgentKitSourceFields = {
  kitRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  kitVersion: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  kitSha256: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u'))
    )
  ),
  kitActivationId: Schema.optionalKey(Id),
  kitActivationType: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)))
}

export const AgentEnvironmentSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('built_in'),
    label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('user_preferences'),
    userId: Id,
    label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('user_kit'),
    userId: Id,
    kitId: Id,
    ...AgentKitSourceFields,
    label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('agent_sync_profile'),
    profileId: Schema.optionalKey(Id),
    userId: Id,
    label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('device_local'),
    label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('workspace_kit'),
    kitId: Id,
    ...AgentKitSourceFields,
    label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('team_default_kit'),
    teamId: Id,
    kitId: Id,
    ...AgentKitSourceFields,
    label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('team_kit'),
    kitId: Id,
    ...AgentKitSourceFields,
    provenance: Schema.optionalKey(
      Schema.Union([
        Schema.Literal('explicit'),
        Schema.Literal('workspace_default'),
        Schema.Literal('workspace_mandatory')
      ])
    ),
    policyRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('marketplace_kit'),
    kitSourceId: Id,
    kitVersionId: Schema.optionalKey(Id),
    kitInstallationId: Schema.optionalKey(Id),
    kitActivationId: Schema.optionalKey(Id),
    label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('step_attempt_override'),
    stepAttemptId: Id,
    label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    kind: Schema.Literal('command_override'),
    label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
  })
])

const ResolvedAgentSkillRequirement = Schema.Struct({
  item: AgentSkillRequirement,
  source: AgentEnvironmentSource
})

const ResolvedAgentPluginRequirement = Schema.Struct({
  item: AgentPluginRequirement,
  source: AgentEnvironmentSource
})

const ResolvedAgentMcpServerRequirement = Schema.Struct({
  item: AgentMcpServerRequirement,
  source: AgentEnvironmentSource
})

const ResolvedAgentHarnessSetting = Schema.Struct({ item: AgentHarnessSetting, source: AgentEnvironmentSource })

const ResolvedProviderAuthRef = Schema.Struct({ item: ProviderAuthRef, source: AgentEnvironmentSource })

const ResolvedRunnerSecretRef = Schema.Struct({ item: RunnerSecretRef, source: AgentEnvironmentSource })

const ResolvedAgentPermissionRequirement = Schema.Struct({
  item: AgentPermissionRequirement,
  source: AgentEnvironmentSource
})

const ResolvedAgentHookRequirement = Schema.Struct({ item: AgentHookRequirement, source: AgentEnvironmentSource })

const ResolvedAgentRuntimeConstraint = Schema.Struct({
  item: AgentRuntimeConstraint,
  source: AgentEnvironmentSource
})

const ResolvedAgentSandboxPolicyRequirement = Schema.Struct({
  item: AgentSandboxPolicyRequirement,
  source: AgentEnvironmentSource
})

export const AgentEnvironment = Schema.Struct({
  harness: AgentHarnessId,
  skills: Schema.Array(ResolvedAgentSkillRequirement),
  plugins: Schema.Array(ResolvedAgentPluginRequirement),
  mcpServers: Schema.Array(ResolvedAgentMcpServerRequirement),
  harnessSettings: Schema.Array(ResolvedAgentHarnessSetting),
  providerAuthRefs: Schema.Array(ResolvedProviderAuthRef),
  runnerSecretRefs: Schema.Array(ResolvedRunnerSecretRef),
  permissions: Schema.Array(ResolvedAgentPermissionRequirement),
  hooks: Schema.Array(ResolvedAgentHookRequirement),
  runtimeConstraints: Schema.Array(ResolvedAgentRuntimeConstraint),
  sandboxPolicyRequirements: Schema.Array(ResolvedAgentSandboxPolicyRequirement),
  warnings: Schema.Array(Schema.String)
})

const KitMarketplaceAgentEnvironmentSyncStates = ['ready', 'needs_sync', 'blocked'] as const

const KitMarketplaceAgentEnvironmentEffectKinds = [
  'skill',
  'plugin',
  'mcp_server',
  'harness_setting',
  'provider_auth_ref',
  'runner_secret_ref',
  'permission',
  'hook',
  'runtime_constraint',
  'sandbox_policy_requirement'
] as const

const KitMarketplaceAgentEnvironmentMaterializerRequirements = [
  'config_writer',
  'provider_auth',
  'runner_secret',
  'bun',
  'sandbox_policy'
] as const

const KitMarketplaceAgentEnvironmentEffect = Schema.Struct({
  kind: Schema.Literals(KitMarketplaceAgentEnvironmentEffectKinds),
  name: Schema.String.check(Schema.isMinLength(1)),
  policy: AgentEnvironmentPolicy,
  source: AgentEnvironmentSource,
  materializerRequirements: Schema.Array(Schema.Literals(KitMarketplaceAgentEnvironmentMaterializerRequirements))
})

const KitMarketplaceAgentEnvironmentSyncPreview = Schema.Struct({
  state: Schema.Literals(KitMarketplaceAgentEnvironmentSyncStates),
  agentEnvironment: AgentEnvironment,
  effects: Schema.Array(KitMarketplaceAgentEnvironmentEffect),
  blockers: Schema.Array(Schema.String),
  drift: Schema.Array(Schema.String)
})

const AgentEnvironmentSyncPlanStatuses = ['ready', 'needs_apply', 'blocked'] as const

const AgentEnvironmentSyncPlanItemKinds = [
  'skill',
  'plugin',
  'mcp_server',
  'harness_setting',
  'provider_auth_ref',
  'runner_secret_ref',
  'permission',
  'hook',
  'runtime_constraint',
  'sandbox_policy_requirement'
] as const

const AgentEnvironmentSyncPlanApplyModes = ['automatic', 'manual', 'verify_only'] as const

const AgentEnvironmentSyncPlanItem = Schema.Struct({
  kind: Schema.Literals(AgentEnvironmentSyncPlanItemKinds),
  name: Schema.String.check(Schema.isMinLength(1)),
  policy: AgentEnvironmentPolicy,
  source: AgentEnvironmentSource,
  materializerRequirements: Schema.Array(Schema.Literals(KitMarketplaceAgentEnvironmentMaterializerRequirements)),
  applyMode: Schema.Literals(AgentEnvironmentSyncPlanApplyModes)
})

export const AgentEnvironmentSyncPlan = Schema.Struct({
  status: Schema.Literals(AgentEnvironmentSyncPlanStatuses),
  targetHarness: AgentHarnessId,
  agentEnvironment: AgentEnvironment,
  items: Schema.Array(AgentEnvironmentSyncPlanItem),
  blockers: Schema.Array(Schema.String),
  drift: Schema.Array(Schema.String)
})

export type AgentEnvironmentPolicy = (typeof AgentEnvironmentPolicy)['Type']

export type AgentHarnessId = (typeof AgentHarnessId)['Type']

export type SkillSource = (typeof SkillSource)['Type']

type PluginSource = (typeof PluginSource)['Type']

type McpServerTransport = (typeof McpServerTransport)['Type']

export type ProviderAuthRef = (typeof ProviderAuthRef)['Type']

export type RunnerSecretRef = (typeof RunnerSecretRef)['Type']

export type AgentSkillRequirement = (typeof AgentSkillRequirement)['Type']

export type AgentPluginRequirement = (typeof AgentPluginRequirement)['Type']

export type AgentMcpServerRequirement = (typeof AgentMcpServerRequirement)['Type']

export type AgentHarnessSetting = (typeof AgentHarnessSetting)['Type']

export type AgentRuntimeConstraint = (typeof AgentRuntimeConstraint)['Type']

export type AgentPermissionRequirement = (typeof AgentPermissionRequirement)['Type']

export type AgentHookRequirement = (typeof AgentHookRequirement)['Type']

export type AgentSandboxPolicyRequirement = (typeof AgentSandboxPolicyRequirement)['Type']

export type AgentEnvironmentFragment = (typeof AgentEnvironmentFragment)['Type']

export type AgentModelPreference = (typeof AgentModelPreference)['Type']

export type UserAgentPreferences = (typeof UserAgentPreferences)['Type']

export type AgentEnvironmentSource = (typeof AgentEnvironmentSource)['Type']

export type AgentEnvironment = (typeof AgentEnvironment)['Type']

type KitMarketplaceAgentEnvironmentEffect = (typeof KitMarketplaceAgentEnvironmentEffect)['Type']

type KitMarketplaceAgentEnvironmentSyncPreview = (typeof KitMarketplaceAgentEnvironmentSyncPreview)['Type']

type AgentEnvironmentSyncPlanItem = (typeof AgentEnvironmentSyncPlanItem)['Type']

export type AgentEnvironmentSyncPlan = (typeof AgentEnvironmentSyncPlan)['Type']

export function findForbiddenAgentEnvironmentSecretPath<ValueType>(value: ValueType): string | undefined {
  return findForbiddenSecretPath(value, [])
}

const SecretLikeValuePattern =
  /(?:^|[^A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|\bBearer\s+[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/

function findForbiddenSecretPath<ValueType>(value: ValueType, path: readonly string[]): string | undefined {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findForbiddenSecretPath(item, [...path, String(index)])

      if (found !== undefined) return found
    }

    return undefined
  }

  if (!RuntimeType.isObject(value) || value === null) return secretStringPath(value, path)

  for (const key of Object.keys(value)) {
    const item = Object.getOwnPropertyDescriptor(value, key)?.value
    const nextPath = [...path, key]

    if (isForbiddenSecretKey(key) && !isAllowedEnvironmentReferenceField(item, nextPath)) return nextPath.join('.')
    const found = findForbiddenSecretPath(item, nextPath)

    if (found !== undefined) return found
  }

  return undefined
}

function secretStringPath<ValueType>(value: ValueType, path: readonly string[]) {
  if (!RuntimeType.isString(value)) return
  const key = path[path.length - 1] ?? ''
  const parentKey = path[path.length - 2] ?? ''

  if (isAllowedEnvironmentReferenceField(value, path)) return

  if (isSecretValueKey(key) && isSecretLikeValue(value)) return path.join('.')

  if (isSecretLikeKey(key) && !isSecretReferenceKey(key) && value.length > 0) return path.join('.')

  if (SecretLikeValuePattern.test(value)) return path.join('.')

  if (/^headers$/i.test(parentKey) && /^(authorization|cookie|set-cookie|x-api-key)$/i.test(key)) return path.join('.')
}

function isForbiddenSecretKey(key: string) {
  return /^(password|token|private_key|secret_value|api_key|access_key|authorization|cookie|set_cookie)$/.test(
    normalizedSecretKey(key)
  )
}

function isSecretValueKey(key: string) {
  return /^(value|secret_value)$/.test(normalizedSecretKey(key))
}

function isSecretLikeKey(key: string) {
  return /(^|_)(token|api_key|access_key|secret|password|private_key|authorization|cookie|set_cookie)(_|$)/.test(
    normalizedSecretKey(key)
  )
}

function isSecretReferenceKey(key: string) {
  return /^(runner_secret_name)$/.test(normalizedSecretKey(key))
}

function isSecretLikeValue(value: string) {
  return /secret|token|password|private/i.test(value) || SecretLikeValuePattern.test(value)
}

function isAllowedEnvironmentReferenceField<ValueType>(value: ValueType, path: readonly string[]) {
  if (!RuntimeType.isString(value)) return false
  const parentKey = path[path.length - 2] ?? ''

  if (!/^(env|headers)$/i.test(parentKey)) return false

  return /^\{env:[A-Z_][A-Z0-9_]*\}$/.test(value) || /^Bearer \{env:[A-Z_][A-Z0-9_]*\}$/.test(value)
}

function normalizedSecretKey(key: string) {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase()
}
