import type {
  ModelPriceFields,
  ModelPriceOverride,
  ModelPriceOverrideInput,
  ModelPriceOverrideRevision,
  ModelPriceShow,
  ModelPriceSourceLayer,
  ModelPriceTokenClass
} from '@kitman/core'
import { ModelPriceTokenClasses, resolveCatalogueModelPrice, resolveEffectiveModelPrice } from '@kitman/core/browser'
import * as RuntimeType from '@kitman/core/runtime-type'
import { BrowserRequestError } from './browser-request'
import { harnessLabel } from './model-routing'

export type ModelPriceDraft = {
  model: string
  harness: string
  profile: string
  input: string | number | undefined
  output: string | number | undefined
  cache: string | number | undefined
}

export type ModelPriceFieldErrors = Partial<Record<keyof ModelPriceDraft | 'form', string>>

export type ModelPriceTarget = {
  readonly model: string
  readonly harness?: string | undefined
  readonly profile?: string | undefined
  readonly override?: ModelPriceOverride | undefined
  readonly inherited?: ModelPriceFields | undefined
  readonly existingOverride?: boolean | undefined
}

export type ModelPriceHistoryTarget = {
  readonly model: string
  readonly ownerTeamId: string
  readonly ownerLabel: string
  readonly harness?: string | undefined
  readonly profile?: string | undefined
}

const usdFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 4
})

const layerLabels: Record<ModelPriceSourceLayer, string> = {
  team_profile: 'Team Profile',
  team_model: 'Team model',
  workspace_profile: 'Workspace Profile',
  workspace_model: 'Workspace model',
  catalogue: 'Catalogue'
}

const tokenClassLabels: Record<ModelPriceTokenClass, string> = {
  input: 'Input',
  output: 'Output',
  cache: 'Cache'
}

export const modelPriceTokenClasses = ModelPriceTokenClasses

export const modelPriceTokenClassLabel = (tokenClass: ModelPriceTokenClass): string => tokenClassLabels[tokenClass]

export const modelPriceLayerLabel = (layer: ModelPriceSourceLayer): string => layerLabels[layer]

export const modelPriceLayerColor = (layer: ModelPriceSourceLayer): 'primary' | 'info' | 'warning' | 'neutral' => {
  if (layer === 'team_profile') return 'primary'

  if (layer === 'workspace_profile') return 'warning'

  if (layer === 'team_model' || layer === 'workspace_model') return 'info'

  return 'neutral'
}

export const formatUsdPerMillion = (usd: number | undefined): string => {
  if (usd === undefined || !Number.isFinite(usd)) return '—'

  if (usd === 0) return '$0.00'

  return usdFormatter.format(usd)
}

export const isSafeHttpUrl = (raw: string | undefined): boolean => {
  if (raw === undefined || raw.trim().length === 0) return false

  try {
    const parsed = new URL(raw)

    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export const modelPriceSourceLabel = (raw: string | undefined): string => {
  if (raw === undefined || raw.trim().length === 0) return '—'

  if (!isSafeHttpUrl(raw)) return raw

  try {
    return new URL(raw).hostname
  } catch {
    return raw
  }
}

export const emptyModelPriceDraft = (): ModelPriceDraft => ({
  model: '',
  harness: '',
  profile: '',
  input: '',
  output: '',
  cache: ''
})

const formatFieldInput = (value: number | undefined): string => (value === undefined ? '' : String(value))

export const draftFromPriceTarget = (target: ModelPriceTarget | undefined): ModelPriceDraft => {
  if (target === undefined) return emptyModelPriceDraft()

  const prices = target.override?.prices

  return {
    model: target.override?.model ?? target.model,
    harness: (target.override?.harness ?? target.harness ?? '').trim(),
    profile: (target.override?.profileName ?? target.profile ?? '').trim(),
    input: formatFieldInput(prices?.input),
    output: formatFieldInput(prices?.output),
    cache: formatFieldInput(prices?.cache)
  }
}

const normalizeText = (value: string | number | null | undefined): string =>
  value === null || value === undefined ? '' : String(value).trim()

export const isSamePriceDraft = (left: ModelPriceDraft, right: ModelPriceDraft): boolean =>
  left.model.trim() === right.model.trim() &&
  left.harness.trim() === right.harness.trim() &&
  left.profile.trim() === right.profile.trim() &&
  normalizeText(left.input) === normalizeText(right.input) &&
  normalizeText(left.output) === normalizeText(right.output) &&
  normalizeText(left.cache) === normalizeText(right.cache)

export const parseUsdPerMillion = (
  raw: string | number | null | undefined
):
  | { readonly valid: true; readonly value: number | undefined }
  | { readonly valid: false; readonly message: string } => {
  if (raw === null || raw === undefined) return { valid: true, value: undefined }

  if (RuntimeType.isNumber(raw)) {
    if (!Number.isFinite(raw) || raw < 0) {
      return { valid: false, message: 'Enter a non-negative number (0 is allowed).' }
    }

    return { valid: true, value: raw }
  }

  const trimmed = raw.trim()

  if (trimmed.length === 0) return { valid: true, value: undefined }

  if (!/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(trimmed)) {
    return { valid: false, message: 'Enter a non-negative number (0 is allowed).' }
  }

  const parsed = Number(trimmed)

  if (!Number.isFinite(parsed) || parsed < 0) {
    return { valid: false, message: 'Enter a non-negative number (0 is allowed).' }
  }

  return { valid: true, value: parsed }
}

export const validateModelPriceDraft = (draft: ModelPriceDraft): ModelPriceFieldErrors => {
  const errors: ModelPriceFieldErrors = {}
  const model = draft.model.trim()

  if (model.length === 0) errors.model = 'Enter a model id.'

  const harness = draft.harness.trim()

  if (harness.length > 64) errors.harness = 'Harness must be 64 characters or fewer.'

  const profile = draft.profile.trim()

  if (profile.length > 80) errors.profile = 'Profile name must be 80 characters or fewer.'

  const input = parseUsdPerMillion(draft.input)
  const output = parseUsdPerMillion(draft.output)
  const cache = parseUsdPerMillion(draft.cache)

  if (!input.valid) errors.input = input.message

  if (!output.valid) errors.output = output.message

  if (!cache.valid) errors.cache = cache.message

  if (
    input.valid &&
    output.valid &&
    cache.valid &&
    input.value === undefined &&
    output.value === undefined &&
    cache.value === undefined
  ) {
    errors.form = 'Set at least one price field. Leave other fields empty to clear them and inherit.'
  }

  return errors
}

export const toModelPriceOverridePayload = (draft: ModelPriceDraft, teamId?: string): ModelPriceOverrideInput => {
  const harness = draft.harness.trim()
  const profile = draft.profile.trim()
  const input = parseUsdPerMillion(draft.input)
  const output = parseUsdPerMillion(draft.output)
  const cache = parseUsdPerMillion(draft.cache)

  return {
    ...(teamId ? { teamId } : undefined),
    ...(harness.length > 0 ? { harness } : undefined),
    ...(profile.length > 0 ? { profile } : undefined),
    ...(input.valid && input.value !== undefined ? { input: input.value } : undefined),
    ...(output.valid && output.value !== undefined ? { output: output.value } : undefined),
    ...(cache.valid && cache.value !== undefined ? { cache: cache.value } : undefined)
  }
}

export const overrideScopeLabel = (override: { readonly owner: ModelPriceOverride['owner'] }): 'Team' | 'Workspace' =>
  override.owner.teamId !== undefined ? 'Team' : 'Workspace'

export const overrideTargetLabel = (override: ModelPriceOverride): string => {
  if (override.profileName) return `Profile ${override.profileName}`

  if (override.profileId) return `Profile ${override.profileId}`

  return `Model ${override.model}`
}

export const overrideHarnessLabel = (harness: string | undefined): string =>
  harness && harness !== 'any' ? harnessLabel(harness) : 'Any harness'

export const isOverrideEditableInOwner = (override: ModelPriceOverride, teamId: string): boolean =>
  teamId.length > 0 ? override.owner.teamId === teamId : override.owner.teamId === undefined

export const dedupeOverrides = (shows: readonly ModelPriceShow[]): readonly ModelPriceOverride[] => {
  const byId = new Map<string, ModelPriceOverride>()

  for (const show of shows) {
    for (const override of show.overrides) {
      if (!byId.has(override.id)) byId.set(override.id, override)
    }
  }

  return [...byId.values()].toSorted((left, right) => {
    const scopeOrder = Number(right.owner.teamId !== undefined) - Number(left.owner.teamId !== undefined)

    if (scopeOrder !== 0) return scopeOrder

    const profileOrder = Number(right.profileId !== undefined) - Number(left.profileId !== undefined)

    if (profileOrder !== 0) return profileOrder

    return overrideTargetLabel(left).localeCompare(overrideTargetLabel(right))
  })
}

export const sortPriceRevisionsNewestFirst = (
  revisions: readonly ModelPriceOverrideRevision[]
): readonly ModelPriceOverrideRevision[] =>
  [...revisions].toSorted((left, right) => {
    const timeOrder = right.createdAt.localeCompare(left.createdAt)

    if (timeOrder !== 0) return timeOrder

    return right.revision - left.revision
  })

export const catalogueListPrices = (harness: string, model: string): ModelPriceFields | undefined =>
  resolveCatalogueModelPrice(harness === 'any' ? undefined : harness, model)?.prices

const overrideLayerOrder: readonly Exclude<ModelPriceSourceLayer, 'catalogue'>[] = [
  'team_profile',
  'team_model',
  'workspace_profile',
  'workspace_model'
]

export const modelPriceOverrideLayer = (
  override: Pick<ModelPriceOverride, 'owner' | 'profileId'>
): Exclude<ModelPriceSourceLayer, 'catalogue'> => {
  if (override.owner.teamId !== undefined) {
    return override.profileId !== undefined ? 'team_profile' : 'team_model'
  }

  return override.profileId !== undefined ? 'workspace_profile' : 'workspace_model'
}

export const resolveInheritedModelPrices = (input: {
  readonly model: string
  readonly harness?: string | undefined
  readonly targetLayer: Exclude<ModelPriceSourceLayer, 'catalogue'>
  readonly overrides: readonly ModelPriceOverride[]
  readonly cataloguePrices?: ModelPriceFields | undefined
}): ModelPriceFields | undefined => {
  const targetIndex = overrideLayerOrder.indexOf(input.targetLayer)
  const lowerLayers = new Set<Exclude<ModelPriceSourceLayer, 'catalogue'>>(overrideLayerOrder.slice(targetIndex + 1))
  const isProfileTarget = input.targetLayer === 'team_profile' || input.targetLayer === 'workspace_profile'
  const targetModel = input.model.toLowerCase()
  const targetHarness = input.harness && input.harness.toLowerCase() !== 'any' ? input.harness.toLowerCase() : undefined

  const candidates = input.overrides
    .filter(override => {
      if (override.model.toLowerCase() !== targetModel) return false

      if (!isProfileTarget && override.profileId !== undefined) return false

      if (!lowerLayers.has(modelPriceOverrideLayer(override))) return false

      const overrideHarness =
        override.harness && override.harness.toLowerCase() !== 'any' ? override.harness.toLowerCase() : undefined

      if (targetHarness === undefined) return overrideHarness === undefined

      return overrideHarness === undefined || overrideHarness === targetHarness
    })
    .toSorted((left, right) => {
      const leftExact = (left.harness?.toLowerCase() ?? 'any') === (targetHarness ?? 'any') ? 0 : 1
      const rightExact = (right.harness?.toLowerCase() ?? 'any') === (targetHarness ?? 'any') ? 0 : 1

      return leftExact - rightExact
    })
    .map(override => ({
      layer: modelPriceOverrideLayer(override),
      revisionId: override.currentRevisionId,
      prices: override.prices
    }))

  const resolved = resolveEffectiveModelPrice({
    ...(targetHarness ? { harness: targetHarness } : undefined),
    model: input.model,
    overrides: candidates
  })

  const fallbackCatalogue = input.cataloguePrices ?? catalogueListPrices(targetHarness ?? 'any', input.model)

  const pickInherited = (tokenClass: ModelPriceTokenClass): number | undefined => {
    const field = resolved.fields[tokenClass]

    if (field !== undefined && field.layer !== 'catalogue') return field.usdPerMillion

    if (fallbackCatalogue?.[tokenClass] !== undefined) return fallbackCatalogue[tokenClass]

    return field?.usdPerMillion
  }

  const inputValue = pickInherited('input')
  const outputValue = pickInherited('output')
  const cacheValue = pickInherited('cache')

  const merged: ModelPriceFields = {
    ...(inputValue !== undefined ? { input: inputValue } : undefined),
    ...(outputValue !== undefined ? { output: outputValue } : undefined),
    ...(cacheValue !== undefined ? { cache: cacheValue } : undefined)
  }

  return Object.keys(merged).length > 0 ? merged : undefined
}

export const modelPriceErrorMessage = <Failure>(error: Failure, fallback: string): string => {
  if (error instanceof BrowserRequestError && error.message.trim().length > 0) return error.message

  if (error instanceof Error && error.message.trim().length > 0) return error.message

  return fallback
}
