import type {
  AcceptableProviderId,
  CatalogModel,
  CustomModelEntry,
  ModelProvider,
  ModelRoutingChoice,
  ModelTier,
  RoutingAvailabilityStatus,
  RoutingPosture,
  RoutingPreviewCell,
  RoutingRole,
  WorkDomain,
  WorkspaceModelRoutingFleet,
  WorkspaceModelRoutingPolicy
} from '@kitman/core'
import {
  buildRoutingPreview,
  defaultWorkspaceModelRoutingPolicy,
  effectiveModelCatalogue,
  WorkDomains
} from '@kitman/core/browser'

export const RoutingHarnessIds = ['claude', 'antigravity', 'codex', 'pi', 'opencode'] as const

export const PreviewRoles = [
  'implementer',
  'planner',
  'pm',
  'designer',
  'reviewer',
  'plan-reviewer',
  'judge',
  'investigator',
  'releaser',
  'researcher',
  'writer'
] as const satisfies readonly RoutingRole[]

const routingHarnessSet: ReadonlySet<string> = new Set(RoutingHarnessIds)

const previewRoleSet: ReadonlySet<string> = new Set(PreviewRoles)

const harnessLabels = {
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  codex: 'Codex',
  pi: 'Pi',
  opencode: 'OpenCode'
} satisfies Record<(typeof RoutingHarnessIds)[number], string>

export const harnessLabel = (harness: string): string => {
  const known = RoutingHarnessIds.find(id => id === harness)

  return known === undefined ? harness : harnessLabels[known]
}

export type PostureOption = {
  readonly value: RoutingPosture
  readonly label: string
  readonly description: string
}

export const postureOptions: readonly PostureOption[] = [
  {
    value: 'best',
    label: 'Best',
    description: 'Prefer flagship models across all effort levels.'
  },
  {
    value: 'balanced',
    label: 'Balanced',
    description: 'Flagship models for medium and high effort; standard or fast tiers for low effort.'
  },
  {
    value: 'budget',
    label: 'Budget',
    description: 'Standard or fast tiers for low and medium effort; flagship reserved for high effort.'
  }
]

const domainLabels: Readonly<Record<WorkDomain, string>> = {
  frontend: 'Frontend',
  design: 'Design',
  backend: 'Backend',
  devops: 'DevOps',
  performance: 'Performance',
  general: 'General'
}

export const domainLabel = (domain: WorkDomain): string => domainLabels[domain]

export const domainFilterItems: readonly { readonly label: string; readonly value: WorkDomain | 'all' }[] = [
  { label: 'All domains', value: 'all' },
  ...WorkDomains.map(domain => ({ label: domainLabels[domain], value: domain }))
]

const roleLabels: Readonly<Record<RoutingRole, string>> = {
  implementer: 'Implementer',
  planner: 'Planner',
  pm: 'PM',
  designer: 'Designer',
  reviewer: 'Reviewer',
  'plan-reviewer': 'Plan reviewer',
  judge: 'Judge',
  investigator: 'Investigator',
  releaser: 'Releaser',
  researcher: 'Researcher',
  writer: 'Writer',
  general: 'General'
}

export const roleLabel = (role: RoutingRole): string => roleLabels[role]

export const providerOptions: readonly { readonly label: string; readonly value: ModelProvider }[] = [
  { label: 'Anthropic', value: 'anthropic' },
  { label: 'Google', value: 'google' },
  { label: 'OpenAI', value: 'openai' },
  { label: 'DeepSeek', value: 'deepseek' },
  { label: 'Other', value: 'other' }
]

export const tierOptions: readonly { readonly label: string; readonly value: ModelTier }[] = [
  { label: 'Flagship', value: 'flagship' },
  { label: 'Standard', value: 'standard' },
  { label: 'Fast', value: 'fast' }
]

export type NormalizedModelRoutingPolicy = {
  readonly posture: RoutingPosture
  readonly disabledHarnesses: readonly string[]
  readonly disabledModels: readonly string[]
  readonly customModels: readonly CustomModelEntry[]
  readonly overrides: Readonly<Record<string, readonly ModelRoutingChoice[]>>
  readonly crossVendorReview: boolean
  readonly acceptedProviders: readonly AcceptableProviderId[]
}

export const normalizeModelRoutingPolicy = (policy?: WorkspaceModelRoutingPolicy): NormalizedModelRoutingPolicy => ({
  posture: policy?.posture ?? defaultWorkspaceModelRoutingPolicy.posture,
  disabledHarnesses: [...(policy?.disabledHarnesses ?? defaultWorkspaceModelRoutingPolicy.disabledHarnesses)],
  disabledModels: [...(policy?.disabledModels ?? defaultWorkspaceModelRoutingPolicy.disabledModels)],
  customModels: [...(policy?.customModels ?? defaultWorkspaceModelRoutingPolicy.customModels)],
  overrides: { ...(policy?.overrides ?? defaultWorkspaceModelRoutingPolicy.overrides) },
  crossVendorReview: policy?.crossVendorReview ?? defaultWorkspaceModelRoutingPolicy.crossVendorReview,
  acceptedProviders: [...(policy?.acceptedProviders ?? defaultWorkspaceModelRoutingPolicy.acceptedProviders)]
})

export const policiesEqual = (a: NormalizedModelRoutingPolicy, b: NormalizedModelRoutingPolicy): boolean =>
  JSON.stringify(a) === JSON.stringify(b)

export const toggleHarnessInPolicy = (
  policy: NormalizedModelRoutingPolicy,
  harness: string,
  enabled: boolean
): NormalizedModelRoutingPolicy => {
  const nextDisabled = enabled
    ? policy.disabledHarnesses.filter(item => item !== harness)
    : policy.disabledHarnesses.includes(harness)
      ? policy.disabledHarnesses
      : [...policy.disabledHarnesses, harness]

  return { ...policy, disabledHarnesses: nextDisabled }
}

export const toggleModelInPolicy = (
  policy: NormalizedModelRoutingPolicy,
  modelId: string,
  enabled: boolean
): NormalizedModelRoutingPolicy => {
  const nextDisabled = enabled
    ? policy.disabledModels.filter(item => item !== modelId)
    : policy.disabledModels.includes(modelId)
      ? policy.disabledModels
      : [...policy.disabledModels, modelId]

  return { ...policy, disabledModels: nextDisabled }
}

export type CustomModelDraft = {
  readonly harness: string
  readonly model: string
  readonly provider: ModelProvider
  readonly tier: ModelTier
}

export const addCustomModelToPolicy = (
  policy: NormalizedModelRoutingPolicy,
  draft: CustomModelDraft
):
  | { readonly ok: true; readonly policy: NormalizedModelRoutingPolicy; readonly id: string }
  | { readonly ok: false; readonly error: string } => {
  const harness = draft.harness.trim().toLowerCase()
  const model = draft.model.trim()

  if (harness.length === 0) return { ok: false, error: 'Choose or enter a harness first.' }

  if (model.length === 0) return { ok: false, error: 'Enter a model identifier first.' }

  const id = `${harness}/${model}`

  const entry: CustomModelEntry = {
    id,
    harness,
    model,
    provider: draft.provider,
    tier: draft.tier
  }

  const remaining = policy.customModels.filter(existing => existing.id !== id)

  return {
    ok: true,
    id,
    policy: {
      ...policy,
      customModels: [...remaining, entry],
      disabledModels: policy.disabledModels.filter(disabled => disabled !== id)
    }
  }
}

export const removeCustomModelFromPolicy = (
  policy: NormalizedModelRoutingPolicy,
  modelId: string
): NormalizedModelRoutingPolicy => ({
  ...policy,
  customModels: policy.customModels.filter(entry => entry.id !== modelId),
  disabledModels: policy.disabledModels.filter(disabled => disabled !== modelId)
})

export type HarnessModelItem = {
  readonly entry: CatalogModel
  readonly enabled: boolean
  readonly isCustom: boolean
}

export type HarnessModelGroup = {
  readonly harness: string
  readonly label: string
  readonly enabled: boolean
  readonly onlineRunnerCount: number
  readonly models: readonly HarnessModelItem[]
}

const isModelDisabledInPolicy = (entry: CatalogModel, disabledModels: ReadonlySet<string>): boolean =>
  disabledModels.has(entry.id) ||
  disabledModels.has(entry.model) ||
  disabledModels.has(`${entry.harness}/${entry.model}`)

export const groupModelsByHarness = (
  policy: NormalizedModelRoutingPolicy,
  fleet: WorkspaceModelRoutingFleet | undefined
): readonly HarnessModelGroup[] => {
  const catalogue = effectiveModelCatalogue(policy.customModels)
  const customIds = new Set(policy.customModels.map(entry => entry.id))
  const disabledHarnesses = new Set(policy.disabledHarnesses)
  const disabledModels = new Set(policy.disabledModels)

  const extraHarnesses = [...new Set([...catalogue.map(entry => entry.harness), ...(fleet?.harnesses ?? [])])].filter(
    harness => !routingHarnessSet.has(harness)
  )

  const orderedHarnesses = [...RoutingHarnessIds, ...extraHarnesses]

  return orderedHarnesses.map(harness => {
    const onlineRunnerCount =
      fleet?.runners.filter(runner => runner.harnesses.includes(harness) && !runner.disabledHarnesses.includes(harness))
        .length ?? 0

    const models = catalogue
      .filter(entry => entry.harness === harness)
      .map(entry => ({
        entry,
        enabled: !isModelDisabledInPolicy(entry, disabledModels),
        isCustom: customIds.has(entry.id)
      }))

    return {
      harness,
      label: harnessLabel(harness),
      enabled: !disabledHarnesses.has(harness),
      onlineRunnerCount,
      models
    }
  })
}

export const formatRoutingChoice = (choice: ModelRoutingChoice): string => {
  if (choice.harness !== undefined && choice.model !== undefined) return `${choice.harness}/${choice.model}`

  if (choice.harness !== undefined) return choice.harness

  if (choice.model !== undefined) return choice.model

  return 'Runner default'
}

export type RoutingAvailabilityBadge = {
  readonly label: string
  readonly color: 'success' | 'warning' | 'neutral'
}

export const availabilityBadge = (status: RoutingAvailabilityStatus): RoutingAvailabilityBadge => {
  switch (status) {
    case 'available':
      return { label: 'Available', color: 'success' }
    case 'held':
      return { label: 'Held', color: 'warning' }
    case 'unavailable':
      return { label: 'Unavailable', color: 'neutral' }
  }
}

/** The provider sign-ins a role's choices need and no online Runner has; undefined when none is missing. */
export const missingSignInsText = (cell: Pick<RoutingPreviewCell, 'missingSignIns'>): string | undefined =>
  cell.missingSignIns === undefined || cell.missingSignIns.length === 0
    ? undefined
    : `No online Runner is signed in to ${cell.missingSignIns
        .map(({ harness, provider }) => `${provider} on ${harnessLabel(harness)}`)
        .join(' or ')}`

export const livePreviewCells = (
  policy: NormalizedModelRoutingPolicy,
  fleet: WorkspaceModelRoutingFleet | undefined,
  serverCells: readonly RoutingPreviewCell[] | undefined,
  dirty: boolean,
  domainFilter: WorkDomain | 'all'
): readonly RoutingPreviewCell[] => {
  if (!dirty && serverCells !== undefined) {
    return serverCells.filter(
      cell => previewRoleSet.has(cell.role) && (domainFilter === 'all' || cell.domain === domainFilter)
    )
  }

  const preview = buildRoutingPreview({
    policy,
    fleetRunners: fleet?.runners,
    domain: domainFilter === 'all' ? undefined : domainFilter,
    roles: PreviewRoles
  })

  return preview.cells
}
