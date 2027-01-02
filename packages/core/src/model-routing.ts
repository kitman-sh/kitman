import * as Schema from 'effect/Schema'
import { AgentEfforts, agentChoices, type AgentChoice, type AgentEffort, type AgentFields } from './loop-layers'
import {
  choiceLack,
  choicesThatCanRun,
  harnessesThatCanRun,
  harnessMeets,
  JudgementNeeds,
  ProviderSignIn,
  type HarnessSupply,
  type RunnerHarnessHold,
  type StepNeeds
} from './runner-eligibility'

export const WorkDomains = ['frontend', 'design', 'backend', 'devops', 'performance', 'general'] as const

export const WorkDomain = Schema.Literals(WorkDomains)

export type WorkDomain = (typeof WorkDomain)['Type']

export const RoutingRoles = [
  'implementer',
  'planner',
  'pm',
  'designer',
  'reviewer',
  'plan-reviewer',
  'investigator',
  'releaser',
  'researcher',
  'writer',
  'judge',
  'general'
] as const

export const RoutingRole = Schema.Literals(RoutingRoles)

export type RoutingRole = (typeof RoutingRole)['Type']

export const RoutingPostures = ['best', 'balanced', 'budget'] as const

export const RoutingPosture = Schema.Literals(RoutingPostures)

export type RoutingPosture = (typeof RoutingPosture)['Type']

export const ModelTiers = ['flagship', 'standard', 'fast'] as const

export const ModelTier = Schema.Literals(ModelTiers)

export type ModelTier = (typeof ModelTier)['Type']

export const ModelProviders = ['anthropic', 'google', 'openai', 'deepseek', 'other'] as const

export const ModelProvider = Schema.Literals(ModelProviders)

export type ModelProvider = (typeof ModelProvider)['Type']

export const StepRoutingSources = ['step-override', 'workspace-override', 'kit-pin', 'auto', 'default'] as const

export const StepRoutingSource = Schema.Literals(StepRoutingSources)

export type StepRoutingSource = (typeof StepRoutingSource)['Type']

export const DomainSources = ['explicit', 'agent', 'paths', 'task-label', 'task-paths', 'repo', 'default'] as const

export const DomainSource = Schema.Literals(DomainSources)

export type DomainSource = (typeof DomainSource)['Type']

export const RoutingAvailabilityStatuses = ['available', 'held', 'unavailable'] as const

export const RoutingAvailabilityStatus = Schema.Literals(RoutingAvailabilityStatuses)

export type RoutingAvailabilityStatus = (typeof RoutingAvailabilityStatus)['Type']

const NonEmptyShortId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))

const NonEmptyModelId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

interface ProviderNeedingAcceptance {
  /** Its Harness and provider together, as a policy accepts it. */
  readonly id: string
  readonly harness: string
  /** The provider's id in that Harness, which starts each of its models' names. */
  readonly provider: string
  readonly label: string
  readonly terms: string
}

/** Providers no Step is routed to until a Workspace admin accepts their data terms. */
export const ProvidersNeedingAcceptance = [
  {
    id: 'opencode/google-ai-plan',
    harness: 'opencode',
    provider: 'google-ai-plan',
    label: 'Google AI Ultra plan in OpenCode',
    terms: 'Google logs prompts, code, tool calls and responses to improve its models, including through human review.'
  }
] as const satisfies readonly ProviderNeedingAcceptance[]

export const AcceptableProviderId = Schema.Literals(ProvidersNeedingAcceptance.map(provider => provider.id))

export type AcceptableProviderId = (typeof AcceptableProviderId)['Type']

const ModelFamilyName = Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/))

export const ModelRoutingChoice = Schema.Struct({
  harness: Schema.optionalKey(NonEmptyShortId),
  model: Schema.optionalKey(NonEmptyModelId),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts))
})

export type ModelRoutingChoice = (typeof ModelRoutingChoice)['Type']

export const CatalogModelStrengths = Schema.Struct({
  roles: Schema.Array(RoutingRole),
  domains: Schema.Array(WorkDomain)
})

export type CatalogModelStrengths = (typeof CatalogModelStrengths)['Type']

export const CatalogModel = Schema.Struct({
  id: NonEmptyModelId,
  harness: NonEmptyShortId,
  model: NonEmptyModelId,
  provider: ModelProvider,
  /** The model line, such as Opus, whatever subscription or version serves it. */
  family: Schema.String.check(Schema.isMinLength(1)),
  tier: ModelTier,
  supportsEffort: Schema.Boolean,
  strengths: CatalogModelStrengths,
  priority: Schema.Finite,
  label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)))
})

export type CatalogModel = (typeof CatalogModel)['Type']

export const CustomModelEntry = Schema.Struct({
  id: NonEmptyModelId,
  harness: NonEmptyShortId,
  model: NonEmptyModelId,
  provider: ModelProvider,
  /** A family of its own when it names none. */
  family: Schema.optionalKey(ModelFamilyName),
  tier: ModelTier,
  supportsEffort: Schema.optionalKey(Schema.Boolean),
  roles: Schema.optionalKey(Schema.Array(RoutingRole)),
  domains: Schema.optionalKey(Schema.Array(WorkDomain)),
  label: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)))
})

export type CustomModelEntry = (typeof CustomModelEntry)['Type']

export const WorkspaceModelRoutingPolicy = Schema.Struct({
  posture: Schema.optionalKey(RoutingPosture),
  disabledHarnesses: Schema.optionalKey(Schema.Array(NonEmptyShortId).check(Schema.isMaxLength(50))),
  disabledModels: Schema.optionalKey(Schema.Array(NonEmptyModelId).check(Schema.isMaxLength(200))),
  customModels: Schema.optionalKey(Schema.Array(CustomModelEntry).check(Schema.isMaxLength(100))),
  overrides: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
      Schema.Array(ModelRoutingChoice).check(Schema.isMinLength(1), Schema.isMaxLength(20))
    ).check(Schema.isMaxProperties(100))
  ),
  crossVendorReview: Schema.optionalKey(Schema.Boolean),
  /** The providers needing acceptance that an admin accepted; none when absent. */
  acceptedProviders: Schema.optionalKey(Schema.Array(AcceptableProviderId).check(Schema.isMaxLength(50)))
})

export type WorkspaceModelRoutingPolicy = (typeof WorkspaceModelRoutingPolicy)['Type']

export const defaultWorkspaceModelRoutingPolicy: Required<WorkspaceModelRoutingPolicy> = {
  posture: 'best',
  disabledHarnesses: [],
  disabledModels: [],
  customModels: [],
  overrides: {},
  crossVendorReview: true,
  acceptedProviders: []
}

export const ProviderAcceptance = Schema.Struct({
  id: AcceptableProviderId,
  label: Schema.String,
  terms: Schema.String,
  accepted: Schema.Boolean
})

export type ProviderAcceptance = (typeof ProviderAcceptance)['Type']

/** Every provider that needs acceptance, and whether the policy accepts it. */
export const providerAcceptance = (policy: WorkspaceModelRoutingPolicy): readonly ProviderAcceptance[] =>
  ProvidersNeedingAcceptance.map(({ id, label, terms }) => ({
    id,
    label,
    terms,
    accepted: policy.acceptedProviders?.includes(id) === true
  }))

/** A choice that names no Harness is judged by its model alone, since a Runner's default may be the listed Harness. */
export const choiceNeedsAcceptance = (choice: AgentChoice, policy: WorkspaceModelRoutingPolicy): boolean => {
  const harness = choice.harness?.trim().toLowerCase()
  const provider = choice.model?.split('/', 1)[0]?.trim().toLowerCase()

  return ProvidersNeedingAcceptance.some(
    listed =>
      listed.provider === provider &&
      (harness === undefined || listed.harness === harness) &&
      policy.acceptedProviders?.includes(listed.id) !== true
  )
}

export const StepRoutingProvenance = Schema.Struct({
  role: RoutingRole,
  domain: WorkDomain,
  domainSource: DomainSource,
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  posture: RoutingPosture,
  source: StepRoutingSource,
  crossVendorAvoided: Schema.optionalKey(ModelProvider)
})

export type StepRoutingProvenance = (typeof StepRoutingProvenance)['Type']

/** Curated model catalogue with capability strengths and base priorities. */
export const CuratedModelCatalogue: readonly CatalogModel[] = [
  {
    id: 'antigravity/gemini-4-neon',
    harness: 'antigravity',
    model: 'gemini-4-neon',
    provider: 'google',
    family: 'neon',
    tier: 'flagship',
    supportsEffort: true,
    strengths: {
      roles: ['investigator', 'releaser', 'researcher', 'reviewer', 'judge'],
      domains: ['backend', 'devops', 'performance']
    },
    priority: 95,
    label: 'Gemini 4 Neon'
  },
  {
    id: 'claude/opus',
    harness: 'claude',
    model: 'opus',
    provider: 'anthropic',
    family: 'opus',
    tier: 'flagship',
    supportsEffort: true,
    strengths: {
      roles: ['planner', 'writer', 'implementer'],
      domains: ['frontend', 'design', 'general']
    },
    priority: 95,
    label: 'Claude Opus'
  },
  {
    id: 'codex/gpt-6.3-astra',
    harness: 'codex',
    model: 'gpt-6.3-astra',
    provider: 'openai',
    family: 'astra',
    tier: 'flagship',
    supportsEffort: true,
    strengths: {
      roles: ['reviewer', 'judge', 'investigator'],
      domains: ['backend']
    },
    priority: 90,
    label: 'GPT-6.3 Astra'
  },
  {
    id: 'pi/openai-codex/gpt-6.3-astra',
    harness: 'pi',
    model: 'openai-codex/gpt-6.3-astra',
    provider: 'openai',
    family: 'astra',
    tier: 'flagship',
    supportsEffort: true,
    strengths: {
      roles: ['reviewer', 'judge', 'investigator'],
      domains: ['backend']
    },
    priority: 85,
    label: 'GPT-6.3 Astra (Pi)'
  },
  {
    id: 'antigravity/claude-opus-5-5',
    harness: 'antigravity',
    model: 'claude-opus-5-5',
    provider: 'anthropic',
    family: 'opus',
    tier: 'flagship',
    supportsEffort: true,
    strengths: {
      roles: ['planner'],
      domains: ['frontend', 'design', 'general']
    },
    priority: 85,
    label: 'Claude Opus 5.5'
  },
  {
    id: 'claude/sonnet',
    harness: 'claude',
    model: 'sonnet',
    provider: 'anthropic',
    family: 'sonnet',
    tier: 'standard',
    supportsEffort: true,
    strengths: {
      roles: ['implementer', 'writer'],
      domains: ['frontend', 'design', 'general']
    },
    priority: 80,
    label: 'Claude Sonnet'
  },
  {
    id: 'opencode/deepseek-v4.1-flash',
    harness: 'opencode',
    model: 'deepseek-v4.1-flash',
    provider: 'deepseek',
    family: 'deepseek-flash',
    tier: 'fast',
    supportsEffort: false,
    strengths: {
      roles: [],
      domains: ['devops', 'backend', 'general']
    },
    priority: 65,
    label: 'DeepSeek v4.1 Flash'
  },
  {
    id: 'claude/haiku',
    harness: 'claude',
    model: 'haiku',
    provider: 'anthropic',
    family: 'haiku',
    tier: 'fast',
    supportsEffort: true,
    strengths: {
      roles: ['writer'],
      domains: ['general']
    },
    priority: 60,
    label: 'Claude Haiku'
  }
] as const

const defaultCustomPriority = (tier: ModelTier): number => {
  switch (tier) {
    case 'flagship':
      return 85
    case 'standard':
      return 75
    case 'fast':
      return 60
  }
}

/** Families kept for planning; building and releasing use them last. */
const reservedFamilies: ReadonlySet<string> = new Set(['neon'])

// A family name has no colon, so no custom model joins another's own family.
const ownFamilyPrefix = 'custom:'

const customEntryToCatalogModel = (entry: CustomModelEntry): CatalogModel => ({
  id: entry.id,
  harness: entry.harness,
  model: entry.model,
  provider: entry.provider,
  family: entry.family ?? `${ownFamilyPrefix}${entry.id}`,
  tier: entry.tier,
  supportsEffort: entry.supportsEffort ?? true,
  strengths: {
    roles: entry.roles ?? [],
    domains: entry.domains ?? []
  },
  priority: defaultCustomPriority(entry.tier),
  ...(entry.label === undefined ? undefined : { label: entry.label })
})

/** Combines the curated catalogue with workspace custom models; matching IDs override curated entries. */
export const effectiveModelCatalogue = (customModels?: readonly CustomModelEntry[]): readonly CatalogModel[] => {
  if (customModels === undefined || customModels.length === 0) return CuratedModelCatalogue

  const customById = new Map(customModels.map(entry => [entry.id, customEntryToCatalogModel(entry)] as const))
  const seen = new Set<string>()
  const merged: CatalogModel[] = []

  for (const curated of CuratedModelCatalogue) {
    const replacement = customById.get(curated.id)

    if (replacement !== undefined) {
      merged.push(replacement)
      seen.add(curated.id)
    } else {
      merged.push(curated)
    }
  }

  for (const custom of customModels) {
    if (!seen.has(custom.id)) merged.push(customEntryToCatalogModel(custom))
  }

  return merged
}

/** Deterministically resolves the provider family of a launch choice from the catalogue or harness/model heuristics. */
export const providerOfChoice = (choice: AgentChoice, customModels?: readonly CustomModelEntry[]): ModelProvider => {
  const catalogue = effectiveModelCatalogue(customModels)
  const harness = choice.harness?.trim().toLowerCase()
  const model = choice.model?.trim().toLowerCase()

  if (harness !== undefined && model !== undefined) {
    const exact = catalogue.find(
      entry =>
        entry.id.toLowerCase() === `${harness}/${model}` ||
        (entry.harness.toLowerCase() === harness && entry.model.toLowerCase() === model)
    )

    if (exact !== undefined) return exact.provider
  } else if (model !== undefined) {
    const byModel = catalogue.filter(entry => entry.model.toLowerCase() === model || entry.id.toLowerCase() === model)
    const providers = new Set(byModel.map(entry => entry.provider))

    if (providers.size === 1) {
      const only = byModel[0]

      if (only !== undefined) return only.provider
    }
  }

  if (harness === 'claude') return 'anthropic'

  if (harness === 'codex') return 'openai'

  if (harness === 'antigravity') {
    if (model?.includes('claude') === true || model?.includes('anthropic') === true) return 'anthropic'

    if (model?.includes('gemini') === true || model?.includes('google') === true) return 'google'

    if (model?.includes('gpt') === true || model?.includes('openai') === true || model?.includes('codex') === true)
      return 'openai'

    if (model?.includes('deepseek') === true) return 'deepseek'

    return 'google'
  }

  if (harness === 'pi') {
    if (model?.includes('openai') === true || model?.includes('codex') === true || model?.includes('gpt') === true)
      return 'openai'

    if (model?.includes('anthropic') === true || model?.includes('claude') === true) return 'anthropic'

    if (model?.includes('gemini') === true || model?.includes('google') === true) return 'google'

    if (model?.includes('deepseek') === true) return 'deepseek'
  }

  if (model !== undefined) {
    if (model.includes('deepseek')) return 'deepseek'

    if (model.includes('claude') || model.includes('anthropic')) return 'anthropic'

    if (model.includes('gemini') || model.includes('google')) return 'google'

    if (model.includes('openai') || model.includes('codex') || model.includes('gpt')) return 'openai'
  }

  return 'other'
}

const baseModelName = (model: string): string => model.slice(model.lastIndexOf('/') + 1)

const wordsOf = (name: string): readonly string[] => name.split(/[^a-z0-9]+/).filter(word => word.length > 0)

/** The family of a launch choice, or of the model a Harness reported it ran; undefined when neither names a known one. */
export const familyOfChoice = (choice: AgentChoice, customModels?: readonly CustomModelEntry[]): string | undefined => {
  const harness = choice.harness?.trim().toLowerCase()
  const model = choice.model?.trim().toLowerCase()

  if (model === undefined || model.length === 0) return undefined

  const catalogue = effectiveModelCatalogue(customModels)
  const sameHarness = catalogue.filter(entry => entry.harness.toLowerCase() === harness)
  const sameModel = (entry: CatalogModel) => baseModelName(entry.model.toLowerCase()) === baseModelName(model)

  const known =
    sameHarness.find(entry => entry.model.toLowerCase() === model) ??
    sameHarness.find(sameModel) ??
    catalogue.find(sameModel)

  if (known !== undefined) return known.family

  // A Harness reports a version or variant, such as `claude-opus-5-5`, for the model it was launched on.
  const words = new Set(wordsOf(baseModelName(model)))

  return catalogue
    .map(entry => entry.family)
    .find(family => !family.startsWith(ownFamilyPrefix) && wordsOf(family).every(word => words.has(word)))
}

const performancePathPattern =
  /(?:^|\/)(?:bench|benchmarks?|perf|performance|profil(?:e|er|ing))(?:\/|$|[._-])|\.bench\.(?:ts|js|tsx|jsx|go|rs|py)$/i

const designPathPattern = /(?:^|\/)(?:design|tokens?|brand|figma)(?:\/|$|[._-])|design[-_]?system|\.svg$/i

const devopsPathPattern =
  /(?:^|\/)(?:dockerfile(?:\.[^/]+)?|docker-compose(?:\.[^/]+)?\.ya?ml|deploy|terraform|helm|k8s|kubernetes|infra|infrastructure|\.github\/workflows|\.gitlab-ci\.ya?ml|ansible|pulumi|charts?)(?:\/|$|\.)|\.(?:tf|tfvars|hcl)$/i

const frontendPathPattern =
  /\.(?:vue|tsx|jsx|css|scss|sass|less|html|svelte|astro)$|(?:^|\/)(?:apps\/web|components|ui|pages|views|layouts|styles|frontend)(?:\/|$)|(?:^|\/)(?:nuxt|vite|next|tailwind)\.config\.[cm]?[jt]s$/i

const backendPathPattern =
  /(?:^|\/)(?:apps\/api|packages\/db|migrations|server|backend|workers?|queues?|services?)(?:\/|$)|\.(?:sql|go|rs|prisma)$|(?:^|\/)(?:drizzle\.config\.[cm]?[jt]s|go\.mod|cargo\.toml)$/i

const classifyPathDomain = (rawPath: string): Exclude<WorkDomain, 'general'> | undefined => {
  const normalized = rawPath.replaceAll('\\', '/').trim()

  if (normalized.length === 0) return undefined

  if (performancePathPattern.test(normalized)) return 'performance'

  if (designPathPattern.test(normalized)) return 'design'

  if (devopsPathPattern.test(normalized)) return 'devops'

  if (frontendPathPattern.test(normalized)) return 'frontend'

  if (backendPathPattern.test(normalized)) return 'backend'

  return undefined
}

const dominantDomainFromPaths = (paths: readonly string[]): WorkDomain | undefined => {
  const counts = new Map<Exclude<WorkDomain, 'general'>, number>()
  let total = 0

  for (const path of paths) {
    const classified = classifyPathDomain(path)

    if (classified === undefined) continue
    total += 1
    counts.set(classified, (counts.get(classified) ?? 0) + 1)
  }

  if (total === 0) return undefined

  const sorted = [...counts.entries()].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const top = sorted[0]

  if (top === undefined) return undefined

  if (sorted.length === 1 || top[1] / total >= 0.75) return top[0]

  return 'general'
}

const labelDomainAliases = new Map<string, Exclude<WorkDomain, 'general'>>([
  ['frontend', 'frontend'],
  ['front-end', 'frontend'],
  ['ui', 'frontend'],
  ['web', 'frontend'],
  ['client', 'frontend'],
  ['css', 'frontend'],
  ['design', 'design'],
  ['design-system', 'design'],
  ['ux', 'design'],
  ['brand', 'design'],
  ['tokens', 'design'],
  ['backend', 'backend'],
  ['back-end', 'backend'],
  ['api', 'backend'],
  ['server', 'backend'],
  ['db', 'backend'],
  ['database', 'backend'],
  ['sql', 'backend'],
  ['migrations', 'backend'],
  ['devops', 'devops'],
  ['dev-ops', 'devops'],
  ['infra', 'devops'],
  ['infrastructure', 'devops'],
  ['ci', 'devops'],
  ['cd', 'devops'],
  ['ci/cd', 'devops'],
  ['deploy', 'devops'],
  ['deployment', 'devops'],
  ['k8s', 'devops'],
  ['kubernetes', 'devops'],
  ['terraform', 'devops'],
  ['helm', 'devops'],
  ['docker', 'devops'],
  ['performance', 'performance'],
  ['perf', 'performance'],
  ['benchmark', 'performance'],
  ['benchmarks', 'performance'],
  ['profiling', 'performance'],
  ['latency', 'performance']
])

const classifyLabelDomain = (rawLabel: string): Exclude<WorkDomain, 'general'> | undefined => {
  const normalized = rawLabel
    .trim()
    .toLowerCase()
    .replace(/^(?:domain|area)\s*[:/]\s*/, '')

  if (normalized.length === 0) return undefined

  return labelDomainAliases.get(normalized)
}

const dominantDomainFromLabels = (labels: readonly string[]): WorkDomain | undefined => {
  const counts = new Map<Exclude<WorkDomain, 'general'>, number>()
  let total = 0

  for (const label of labels) {
    const classified = classifyLabelDomain(label)

    if (classified === undefined) continue
    total += 1
    counts.set(classified, (counts.get(classified) ?? 0) + 1)
  }

  if (total === 0) return undefined

  const sorted = [...counts.entries()].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const top = sorted[0]

  if (top === undefined) return undefined

  if (sorted.length === 1 || top[1] / total >= 0.75) return top[0]

  return 'general'
}

const urlPrefixPattern = /^[a-z][a-z0-9+.-]*:\/\//i

const pathTokenTrimLeading = /^[`'"([{<*]+/

const pathTokenTrimTrailing = /[`'"\])}>*,;:!?]+$/

const pathTokenCandidatePattern = /(?:\/|\.[a-z0-9]{1,10}$|^dockerfile(?:\.[^/]+)?$)/i

/**
 * Deterministically extracts file/module path candidates from free-form Task text (title, description,
 * acceptance criteria) for Step-1 domain inference without invoking any LLM.
 */
export const extractTaskPaths = (texts: readonly (string | null | undefined)[]): readonly string[] => {
  const seen = new Set<string>()
  const paths: string[] = []

  for (const text of texts) {
    if (text === undefined || text === null || text.length === 0) continue

    for (const rawToken of text.split(/[\s`'"()[\]{}<>,;|]+/)) {
      const token = rawToken
        .replace(pathTokenTrimLeading, '')
        .replace(pathTokenTrimTrailing, '')
        .replace(/\.+$/, '')
        .trim()

      if (token.length === 0 || urlPrefixPattern.test(token)) continue

      if (!pathTokenCandidatePattern.test(token)) continue

      if (classifyPathDomain(token) === undefined) continue

      if (!seen.has(token)) {
        seen.add(token)
        paths.push(token)
      }
    }
  }

  return paths
}

export interface InferWorkDomainInput {
  readonly explicit?: WorkDomain | undefined
  readonly agentDomain?: WorkDomain | undefined
  readonly changedPaths?: readonly string[] | undefined
  readonly taskLabels?: readonly string[] | undefined
  readonly taskPaths?: readonly string[] | undefined
  readonly repoDomain?: WorkDomain | undefined
  readonly repoMarkers?: readonly string[] | undefined
}

export interface InferredWorkDomain {
  readonly domain: WorkDomain
  readonly source: DomainSource
}

/**
 * Resolves work domain deterministically in strict precedence order:
 * explicit -> agentDomain -> changedPaths -> taskLabels -> taskPaths -> repoDomain -> repoMarkers -> general.
 */
export const inferWorkDomain = (input: InferWorkDomainInput): InferredWorkDomain => {
  if (input.explicit !== undefined) return { domain: input.explicit, source: 'explicit' }

  if (input.agentDomain !== undefined) return { domain: input.agentDomain, source: 'agent' }

  if (input.changedPaths !== undefined && input.changedPaths.length > 0) {
    const fromPaths = dominantDomainFromPaths(input.changedPaths)

    if (fromPaths !== undefined) return { domain: fromPaths, source: 'paths' }
  }

  if (input.taskLabels !== undefined && input.taskLabels.length > 0) {
    const fromLabels = dominantDomainFromLabels(input.taskLabels)

    if (fromLabels !== undefined) return { domain: fromLabels, source: 'task-label' }
  }

  if (input.taskPaths !== undefined && input.taskPaths.length > 0) {
    const fromTaskPaths = dominantDomainFromPaths(input.taskPaths)

    if (fromTaskPaths !== undefined) return { domain: fromTaskPaths, source: 'task-paths' }
  }

  if (input.repoDomain !== undefined) return { domain: input.repoDomain, source: 'repo' }

  if (input.repoMarkers !== undefined && input.repoMarkers.length > 0) {
    const fromMarkers = dominantDomainFromPaths(input.repoMarkers)

    if (fromMarkers !== undefined) return { domain: fromMarkers, source: 'repo' }
  }

  return { domain: 'general', source: 'default' }
}

const exactRoleByAgentId = new Map<string, RoutingRole>([
  ['implementer', 'implementer'],
  ['planned-implementer', 'implementer'],
  ['builder', 'implementer'],
  ['coder', 'implementer'],
  ['developer', 'implementer'],
  ['fixer', 'implementer'],
  ['planner', 'planner'],
  ['architect', 'planner'],
  ['designer', 'designer'],
  ['pm', 'pm'],
  ['product-manager', 'pm'],
  ['reviewer', 'reviewer'],
  ['code-reviewer', 'reviewer'],
  ['quality-reviewer', 'reviewer'],
  ['plan-reviewer', 'plan-reviewer'],
  ['security-reviewer', 'reviewer'],
  ['pr-reviewer', 'reviewer'],
  ['investigator', 'investigator'],
  ['debugger', 'investigator'],
  ['climber', 'investigator'],
  ['triager', 'investigator'],
  ['releaser', 'releaser'],
  ['deployer', 'releaser'],
  ['conductor', 'releaser'],
  ['researcher', 'researcher'],
  ['surveyor', 'researcher'],
  ['explorer', 'researcher'],
  ['analyst', 'researcher'],
  ['writer', 'writer'],
  ['documenter', 'writer'],
  ['docs', 'writer'],
  ['judge', 'judge'],
  ['platform-judge', 'judge'],
  ['oversight', 'judge'],
  ['evaluator', 'judge']
])

/** Maps common agent IDs to canonical routing roles when an explicit role is not declared. */
export const resolveRoutingRole = (agentId?: string, explicitRole?: RoutingRole): RoutingRole => {
  if (explicitRole !== undefined) return explicitRole

  const normalized = agentId?.trim().toLowerCase()

  if (normalized === undefined || normalized.length === 0) return 'general'

  const exact = exactRoleByAgentId.get(normalized)

  if (exact !== undefined) return exact

  if (normalized.includes('judge') || normalized.includes('oversight')) return 'judge'

  if (normalized.includes('review')) return 'reviewer'

  if (normalized.includes('implement') || normalized.includes('build')) return 'implementer'

  if (normalized.includes('plan')) return 'planner'

  if (normalized.includes('investigat') || normalized.includes('debug')) return 'investigator'

  if (normalized.includes('release') || normalized.includes('deploy') || normalized.includes('conductor'))
    return 'releaser'

  if (normalized.includes('research') || normalized.includes('survey')) return 'researcher'

  if (normalized.includes('writ') || normalized.includes('doc')) return 'writer'

  return 'general'
}

const tierFitScore = (tier: ModelTier, effort: AgentEffort | undefined, posture: RoutingPosture): number => {
  if (posture === 'best') {
    if (tier === 'flagship') return 100

    if (tier === 'standard') return 50

    return 0
  }

  if (posture === 'balanced') {
    if (effort === 'low') {
      if (tier === 'standard') return 100

      if (tier === 'fast') return 80

      return 0
    }

    if (tier === 'flagship') return 100

    if (tier === 'standard') return 50

    return 0
  }

  // budget
  if (effort === 'high' || effort === 'xhigh') {
    if (tier === 'flagship') return 100

    if (tier === 'standard') return 50

    return 0
  }

  if (effort === 'low') {
    if (tier === 'fast') return 100

    if (tier === 'standard') return 80

    return 0
  }

  if (tier === 'standard') return 100

  if (tier === 'fast') return 80

  return 0
}

const scoreCatalogModel = (
  entry: CatalogModel,
  role: RoutingRole,
  domain: WorkDomain,
  effort: AgentEffort | undefined,
  posture: RoutingPosture
): number => {
  const tierScore = tierFitScore(entry.tier, effort, posture)
  const domainScore = entry.strengths.domains.includes(domain) ? (domain === 'general' ? 10 : 30) : 0
  const roleScore = role !== 'general' && entry.strengths.roles.includes(role) ? 35 : 0

  return tierScore + domainScore + roleScore
}

interface FamilyRanking {
  /** Family order within a tier; any other family follows them. */
  readonly families: readonly string[]
  /** `by-posture` orders the tiers by posture and effort. */
  readonly tiers: 'by-posture' | 'best-first' | 'flagship-only'
  readonly reservedLast?: true
  /** A family that ranks as a flagship whatever its tier, unless the posture puts its own tier sooner. */
  readonly asFlagship?: string
  /** A vendor whose models are never chosen. */
  readonly never?: ModelProvider
}

const buildingRanking: FamilyRanking = { families: ['opus', 'astra'], tiers: 'best-first', reservedLast: true }

/** Roles ranked by family and tier; every other role is ranked by score. */
const familyRankings: Readonly<Partial<Record<RoutingRole, FamilyRanking>>> = {
  planner: { families: ['neon', 'opus', 'astra'], tiers: 'by-posture' },
  pm: { families: ['opus', 'neon', 'astra'], tiers: 'by-posture' },
  designer: { families: ['opus', 'astra', 'neon'], tiers: 'flagship-only' },
  implementer: buildingRanking,
  releaser: buildingRanking,
  reviewer: { families: ['sonnet', 'astra', 'opus'], tiers: 'by-posture', asFlagship: 'sonnet', never: 'google' },
  'plan-reviewer': { families: ['opus', 'astra'], tiers: 'by-posture', never: 'google' }
}

const rankByFamily = (
  entries: readonly CatalogModel[],
  ranking: FamilyRanking,
  effort: AgentEffort | undefined,
  posture: RoutingPosture
): readonly CatalogModel[] => {
  const groups = new Map<string, CatalogModel[]>()

  for (const entry of entries) {
    const key = `${entry.tier}:${entry.family}`
    const group = groups.get(key)

    if (group === undefined) groups.set(key, [entry])
    else group.push(entry)
  }

  const tierPlace = (tier: ModelTier) =>
    ranking.tiers === 'by-posture' ? -tierFitScore(tier, effort, posture) : ModelTiers.indexOf(tier)

  const placeOfTier = (tier: ModelTier, family: string) =>
    family === ranking.asFlagship ? Math.min(tierPlace(tier), tierPlace('flagship')) : tierPlace(tier)

  const familyPlace = (family: string) => {
    const place = ranking.families.indexOf(family)

    return place === -1 ? ranking.families.length : place
  }

  return [...groups.values()]
    .flatMap(group => {
      const models = group.toSorted((a, b) => b.priority - a.priority)
      const first = models[0]

      return first === undefined
        ? []
        : [
            {
              models,
              reserved: ranking.reservedLast === true && reservedFamilies.has(first.family) ? 1 : 0,
              tier: placeOfTier(first.tier, first.family),
              family: familyPlace(first.family),
              priority: first.priority
            }
          ]
    })
    .toSorted((a, b) => a.reserved - b.reserved || a.tier - b.tier || a.family - b.family || b.priority - a.priority)
    .flatMap(group => group.models)
}

const rankByScore = (
  entries: readonly CatalogModel[],
  role: RoutingRole,
  domain: WorkDomain,
  effort: AgentEffort | undefined,
  posture: RoutingPosture
): readonly CatalogModel[] =>
  entries
    .map((entry, index) => ({ entry, index, score: scoreCatalogModel(entry, role, domain, effort, posture) }))
    .toSorted((a, b) => b.score - a.score || b.entry.priority - a.entry.priority || a.index - b.index)
    .map(item => item.entry)

/**
 * Moves a vendor's models last within each tier, leaving every tier its places and the `kept` family where it is;
 * undefined when no tier has another's.
 */
const vendorLastInTier = (
  ranked: readonly CatalogModel[],
  vendor: ModelProvider,
  kept: string | undefined
): readonly CatalogModel[] | undefined => {
  const moved = ranked.filter(entry => entry.family !== kept)

  const tiers = ModelTiers.map(tier => {
    const models = moved.filter(entry => entry.tier === tier)
    const others = models.filter(entry => entry.provider !== vendor)
    const authors = models.filter(entry => entry.provider === vendor)

    return { tier, avoided: others.length > 0 && authors.length > 0, models: [...others, ...authors] }
  })

  if (!tiers.some(({ avoided }) => avoided)) return undefined

  return ranked.flatMap(entry => {
    if (entry.family === kept) return [entry]
    const placeInTier = moved.slice(0, moved.indexOf(entry)).filter(earlier => earlier.tier === entry.tier).length

    return tiers.find(({ tier }) => tier === entry.tier)?.models.slice(placeInTier, placeInTier + 1) ?? []
  })
}

const familyBehindOtherFlagships = (ranked: readonly CatalogModel[], family: string): readonly CatalogModel[] => {
  const end = ranked.findLastIndex(entry => entry.tier === 'flagship' && entry.family !== family) + 1
  const ahead = ranked.slice(0, end)

  return [
    ...ahead.filter(entry => entry.family !== family),
    ...ahead.filter(entry => entry.family === family),
    ...ranked.slice(end)
  ]
}

const isModelDisabled = (entry: CatalogModel, disabledModels: ReadonlySet<string>): boolean =>
  disabledModels.has(entry.id) ||
  disabledModels.has(entry.model) ||
  disabledModels.has(`${entry.harness}/${entry.model}`)

const withDefaultEffort = (choice: AgentChoice, effort: AgentEffort | undefined): AgentChoice => ({
  ...(choice.harness === undefined ? undefined : { harness: choice.harness }),
  ...(choice.model === undefined ? undefined : { model: choice.model }),
  ...(choice.effort !== undefined ? { effort: choice.effort } : effort === undefined ? undefined : { effort })
})

/** The role whose Workspace override also covers this one. */
const coveringRole: Readonly<Partial<Record<RoutingRole, RoutingRole>>> = { pm: 'planner', 'plan-reviewer': 'reviewer' }

/** The overrides that cover a role in a domain, the most specific first. */
const workspaceOverridesOf = (
  overrides: WorkspaceModelRoutingPolicy['overrides'],
  role: RoutingRole,
  domain: WorkDomain
) => {
  const covering = coveringRole[role]

  return (covering === undefined ? [role] : [role, covering]).flatMap(covered => [
    overrides?.[`${covered}:${domain}`] ?? [],
    overrides?.[covered] ?? []
  ])
}

const defaultEffortByRole: Readonly<Partial<Record<RoutingRole, AgentEffort>>> = { designer: 'high' }

export interface RouteModelChoicesInput {
  readonly policy?: WorkspaceModelRoutingPolicy | undefined
  readonly role?: RoutingRole | undefined
  readonly agentId?: string | undefined
  readonly domain?: WorkDomain | undefined
  readonly domainSource?: DomainSource | undefined
  readonly effort?: AgentEffort | undefined
  readonly stepOverride?: readonly AgentChoice[] | AgentChoice | undefined
  readonly kitAgent?: (AgentChoice & Pick<AgentFields, 'fallbacks' | 'role' | 'domain'>) | undefined
  readonly avoidProvider?: ModelProvider | undefined
  /** The family that wrote the plan a `plan-reviewer` reviews. */
  readonly avoidFamily?: string | undefined
  readonly domainContext?: InferWorkDomainInput | undefined
  /** Auto routing ranks only Harnesses that meet them; pinned and overridden choices are the caller's to check. */
  readonly needs?: StepNeeds | undefined
  /** Prefer low effort and fast-tier models for mechanical steps (e.g. releaser, runnerStopped, deliverable). */
  readonly mechanical?: boolean | undefined
}

export const LeftOutChoice = Schema.Struct({
  ...ModelRoutingChoice.fields,
  reason: Schema.Literal('not_accepted')
})

export type LeftOutChoice = (typeof LeftOutChoice)['Type']

export interface RouteModelChoicesResult {
  /** Empty when the policy enables no model the role may take: a flagship for some, another vendor's for others. */
  readonly choices: readonly AgentChoice[]
  readonly provenance: StepRoutingProvenance
  /** The choices routing would have taken had their provider been accepted. */
  readonly leftOut: readonly LeftOutChoice[]
}

/**
 * Computes ordered launch choices and provenance using the strict precedence fold:
 * step-override -> workspace-override -> kit-pin -> auto (dynamic router) -> default.
 * A layer left with no choice whose provider is accepted falls through to the next.
 */
export const routeModelChoices = (input: RouteModelChoicesInput): RouteModelChoicesResult => {
  const policy = input.policy ?? defaultWorkspaceModelRoutingPolicy
  const posture = policy.posture ?? defaultWorkspaceModelRoutingPolicy.posture
  const crossVendorReview = policy.crossVendorReview ?? defaultWorkspaceModelRoutingPolicy.crossVendorReview
  const role = resolveRoutingRole(input.agentId, input.role ?? input.kitAgent?.role)

  const effort =
    input.effort ?? input.kitAgent?.effort ?? (input.mechanical === true ? 'low' : defaultEffortByRole[role])

  const resolvedDomain: InferredWorkDomain =
    input.domain !== undefined
      ? { domain: input.domain, source: input.domainSource ?? 'explicit' }
      : inferWorkDomain({
          ...input.domainContext,
          agentDomain: input.domainContext?.agentDomain ?? input.kitAgent?.domain
        })

  const baseProvenance = {
    role,
    domain: resolvedDomain.domain,
    domainSource: resolvedDomain.source,
    ...(effort === undefined ? undefined : { effort }),
    posture
  }

  const leftOut: LeftOutChoice[] = []

  const acceptedOf = <Choice extends AgentChoice>(choices: readonly Choice[]): readonly Choice[] =>
    choices.filter(choice => {
      if (!choiceNeedsAcceptance(choice, policy)) return true

      if (!leftOut.some(({ harness, model }) => harness === choice.harness && model === choice.model))
        leftOut.push({ ...withDefaultEffort(choice, undefined), reason: 'not_accepted' })

      return false
    })

  // 1. Explicit step override
  if (input.stepOverride !== undefined) {
    const rawOverrides = Array.isArray(input.stepOverride) ? input.stepOverride : [input.stepOverride]

    const meaningful = acceptedOf(
      rawOverrides.filter(
        choice => choice.harness !== undefined || choice.model !== undefined || choice.effort !== undefined
      )
    )

    if (meaningful.length > 0) {
      return {
        choices: meaningful.map(choice => withDefaultEffort(choice, effort)),
        provenance: { ...baseProvenance, source: 'step-override' },
        leftOut
      }
    }
  }

  // 2. Workspace explicit override (`<role>:<domain>` before `<role>`, then those of the role that covers it)
  for (const override of workspaceOverridesOf(policy.overrides, role, resolvedDomain.domain)) {
    const choices = acceptedOf(override)

    if (choices.length > 0) {
      return {
        choices: choices.map(choice => withDefaultEffort(choice, effort)),
        provenance: { ...baseProvenance, source: 'workspace-override' },
        leftOut
      }
    }
  }

  // 3. Kit explicit harness/model pin
  if (input.kitAgent !== undefined && (input.kitAgent.harness !== undefined || input.kitAgent.model !== undefined)) {
    const pinnedAgent =
      effort === undefined || input.kitAgent.effort !== undefined ? input.kitAgent : { ...input.kitAgent, effort }

    const choices = acceptedOf(agentChoices(pinnedAgent))

    if (choices.length > 0) return { choices, provenance: { ...baseProvenance, source: 'kit-pin' }, leftOut }
  }

  // 4. Dynamic router
  const disabledHarnesses = new Set(policy.disabledHarnesses ?? [])
  const disabledModels = new Set(policy.disabledModels ?? [])
  const catalogue = effectiveModelCatalogue(policy.customModels)

  const ranking = familyRankings[role]

  const enabled = catalogue.filter(
    entry =>
      !disabledHarnesses.has(entry.harness) &&
      !isModelDisabled(entry, disabledModels) &&
      harnessMeets(entry.harness, input.needs ?? {})
  )

  const allowed = acceptedOf(
    enabled.filter(
      entry =>
        (ranking?.tiers !== 'flagship-only' || entry.tier === 'flagship') &&
        (ranking?.never === undefined || entry.provider !== ranking.never)
    )
  )

  const ranked =
    ranking === undefined
      ? rankByScore(allowed, role, resolvedDomain.domain, effort, posture)
      : rankByFamily(allowed, ranking, effort, posture)

  const refusedAll = ranking?.tiers === 'flagship-only' || (ranking?.never !== undefined && enabled.length > 0)

  if (ranked.length === 0 && !refusedAll) {
    // 5. Safety net fallback
    return {
      choices: [effort === undefined ? {} : { effort }],
      provenance: { ...baseProvenance, source: 'default' },
      leftOut
    }
  }

  const avoidedVendor =
    crossVendorReview && (role === 'reviewer' || role === 'judge') && input.avoidProvider !== 'other'
      ? input.avoidProvider
      : undefined

  const crossVendor =
    avoidedVendor === undefined ? undefined : vendorLastInTier(ranked, avoidedVendor, ranking?.asFlagship)

  // The kept family may still put the author's vendor first, and then nothing was avoided.
  const crossVendorAvoided =
    crossVendor === undefined || crossVendor[0]?.provider === avoidedVendor ? undefined : avoidedVendor

  const ordered =
    role === 'plan-reviewer' && input.avoidFamily !== undefined
      ? familyBehindOtherFlagships(ranked, input.avoidFamily)
      : (crossVendor ?? ranked)

  const tiered =
    input.mechanical === true
      ? ordered
          .map((entry, index) => ({ entry, index }))
          .toSorted((a, b) => ModelTiers.indexOf(b.entry.tier) - ModelTiers.indexOf(a.entry.tier) || a.index - b.index)
          .map(item => item.entry)
      : ordered

  const choices: AgentChoice[] = tiered.map(entry => ({
    harness: entry.harness,
    model: entry.model,
    ...(effort !== undefined && entry.supportsEffort ? { effort } : undefined)
  }))

  return {
    choices,
    provenance: {
      ...baseProvenance,
      source: 'auto',
      ...(crossVendorAvoided === undefined ? undefined : { crossVendorAvoided })
    },
    leftOut
  }
}

export const RoutingPreviewCell = Schema.Struct({
  role: RoutingRole,
  domain: WorkDomain,
  choices: Schema.Array(ModelRoutingChoice),
  primary: ModelRoutingChoice,
  provenance: StepRoutingProvenance,
  availability: RoutingAvailabilityStatus,
  activeChoice: Schema.optionalKey(ModelRoutingChoice),
  activeChoiceIndex: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** The provider sign-ins its choices need and no online Runner has, though a later choice may be available. */
  missingSignIns: Schema.optionalKey(Schema.Array(ProviderSignIn)),
  leftOut: Schema.optionalKey(Schema.Array(LeftOutChoice))
})

export type RoutingPreviewCell = (typeof RoutingPreviewCell)['Type']

export const RoutingPreviewMatrix = Schema.Struct({
  posture: RoutingPosture,
  roles: Schema.Array(RoutingRole),
  domains: Schema.Array(WorkDomain),
  cells: Schema.Array(RoutingPreviewCell)
})

export type RoutingPreviewMatrix = (typeof RoutingPreviewMatrix)['Type']

export interface BuildRoutingPreviewInput {
  readonly policy?: WorkspaceModelRoutingPolicy | undefined
  /** What each online Runner offers; left out when the fleet is unknown. */
  readonly fleetRunners?: readonly HarnessSupply[] | undefined
  readonly fleetHolds?: readonly RunnerHarnessHold[] | undefined
  readonly domain?: WorkDomain | undefined
  readonly roles?: readonly RoutingRole[] | undefined
  readonly effortByRole?: Readonly<Partial<Record<RoutingRole, AgentEffort>>> | undefined
}

interface PreviewAvailability {
  readonly availability: RoutingAvailabilityStatus
  readonly activeChoice?: AgentChoice | undefined
  readonly activeChoiceIndex?: number | undefined
}

const fleetOffers = (fleetRunners: readonly HarnessSupply[], choice: AgentChoice) =>
  fleetRunners.some(runner =>
    choice.harness === undefined ? runner.harnesses.length > 0 : choiceLack(runner, choice) === undefined
  )

const signInsMissing = (choices: readonly AgentChoice[], fleetRunners: readonly HarnessSupply[]) => {
  const missing = choices.flatMap(choice => {
    if (fleetOffers(fleetRunners, choice)) return []

    // A Runner with no Harness lacks the sign-in too, which names it for a fleet without the Harness.
    return [...fleetRunners, { harnesses: [] }].flatMap(runner => {
      const lack = choiceLack(runner, choice)

      return lack !== undefined && 'signIn' in lack && lack.signIn !== undefined ? [lack.signIn] : []
    })
  })

  return [...new Map(missing.map(signIn => [`${signIn.harness}/${signIn.provider}`, signIn])).values()]
}

const evaluatePreviewAvailability = (
  choices: readonly AgentChoice[],
  fleetRunners: readonly HarnessSupply[] | undefined,
  fleetHolds: readonly RunnerHarnessHold[] | undefined
): PreviewAvailability => {
  const holds = fleetHolds ?? []
  let anyHeld = false

  for (const [index, choice] of choices.entries()) {
    const harness = choice.harness

    if (fleetRunners !== undefined && !fleetOffers(fleetRunners, choice)) continue

    const isHeld =
      harness !== undefined &&
      holds.some(hold => hold.harness === harness && (hold.model === (choice.model ?? '') || hold.model === ''))

    if (isHeld) {
      anyHeld = true
      continue
    }

    return { availability: 'available', activeChoice: choice, activeChoiceIndex: index }
  }

  return { availability: anyHeld ? 'held' : 'unavailable' }
}

/** Builds the role × domain routing preview matrix intersected with live fleet supply. */
export const buildRoutingPreview = (input: BuildRoutingPreviewInput = {}): RoutingPreviewMatrix => {
  const posture = input.policy?.posture ?? defaultWorkspaceModelRoutingPolicy.posture
  const roles = input.roles ?? RoutingRoles
  const domains = input.domain === undefined ? WorkDomains : [input.domain]
  const cells: RoutingPreviewCell[] = []

  for (const role of roles) {
    const effort = input.effortByRole?.[role]

    const needs: StepNeeds = role === 'judge' ? JudgementNeeds : {}
    const fleetRunners = input.fleetRunners?.map(runner => harnessesThatCanRun(runner, needs))

    for (const domain of domains) {
      const routed = routeModelChoices({
        policy: input.policy,
        role,
        domain,
        domainSource: 'explicit',
        effort,
        needs
      })

      const choices = choicesThatCanRun(routed.choices, needs)

      const status = evaluatePreviewAvailability(choices, fleetRunners, input.fleetHolds)
      const missingSignIns = fleetRunners === undefined ? [] : signInsMissing(choices, fleetRunners)

      cells.push({
        role,
        domain,
        choices,
        // With nothing runnable, the routed pick stays visible as the one to fix.
        primary: choices[0] ?? routed.choices[0] ?? {},
        provenance: routed.provenance,
        availability: status.availability,
        ...(status.activeChoice === undefined ? undefined : { activeChoice: status.activeChoice }),
        ...(status.activeChoiceIndex === undefined ? undefined : { activeChoiceIndex: status.activeChoiceIndex }),
        ...(missingSignIns.length === 0 ? undefined : { missingSignIns }),
        ...(routed.leftOut.length === 0 ? undefined : { leftOut: routed.leftOut })
      })
    }
  }

  return { posture, roles, domains, cells }
}
