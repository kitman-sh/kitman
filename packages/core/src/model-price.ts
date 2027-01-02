import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { AntigravityEffortSuffixPattern, ModelProfileOwner } from './model-profile'

/** Version stamp of Kitman's shipped model price catalogue (bumped whenever list prices or entries change). */
export const MODEL_PRICE_CATALOGUE_VERSION = '2027-01-02.1'

export const ModelPriceTokenClasses = ['input', 'output', 'cache'] as const

export const ModelPriceTokenClass = Schema.Literals(ModelPriceTokenClasses)

export type ModelPriceTokenClass = (typeof ModelPriceTokenClass)['Type']

export const ModelPriceSourceLayers = [
  'team_profile',
  'team_model',
  'workspace_profile',
  'workspace_model',
  'catalogue'
] as const

export const ModelPriceSourceLayer = Schema.Literals(ModelPriceSourceLayers)

export type ModelPriceSourceLayer = (typeof ModelPriceSourceLayer)['Type']

const NonNegativeUsdPerMillion = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/** Optional USD per 1,000,000 tokens for each token class. `0` is allowed (e.g. subscriptions). */
export const ModelPriceFields = Schema.Struct({
  input: Schema.optionalKey(NonNegativeUsdPerMillion),
  output: Schema.optionalKey(NonNegativeUsdPerMillion),
  cache: Schema.optionalKey(NonNegativeUsdPerMillion)
})

export type ModelPriceFields = (typeof ModelPriceFields)['Type']

/** One versioned list-price entry shipped with Kitman for a Harness and canonical model id. */
export const ModelPriceCatalogueEntry = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  harness: Schema.String.check(Schema.isMinLength(1)),
  model: Schema.String.check(Schema.isMinLength(1)),
  aliases: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
  prices: ModelPriceFields,
  contextWindow: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  asOf: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)),
  source: Schema.String.check(Schema.isMinLength(1))
})

export type ModelPriceCatalogueEntry = (typeof ModelPriceCatalogueEntry)['Type']

/**
 * Kitman's shipped list-price catalogue (USD per 1M tokens), updated with Kitman releases.
 * Owners override any field independently via Workspace or Team overrides (0 allowed for subscriptions).
 */
export const ModelPriceCatalogue: readonly ModelPriceCatalogueEntry[] = [
  {
    id: 'antigravity/gemini-4-neon',
    harness: 'antigravity',
    model: 'gemini-4-neon',
    aliases: ['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'],
    prices: { input: 2.0, output: 12.0, cache: 0.2 },
    contextWindow: 1_000_000,
    asOf: '2027-01-02',
    source: 'https://ai.google.dev/gemini-api/docs/pricing'
  },
  {
    id: 'antigravity/claude-opus-5-5',
    harness: 'antigravity',
    model: 'claude-opus-5-5',
    aliases: ['claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high', 'claude-opus-5-5-xhigh'],
    prices: { input: 5.0, output: 25.0, cache: 0.5 },
    contextWindow: 200_000,
    asOf: '2027-01-02',
    source: 'https://www.anthropic.com/pricing'
  },
  {
    id: 'claude/opus',
    harness: 'claude',
    model: 'opus',
    aliases: ['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-5', 'claude-opus-4'],
    prices: { input: 5.0, output: 25.0, cache: 0.5 },
    contextWindow: 200_000,
    asOf: '2027-01-02',
    source: 'https://www.anthropic.com/pricing'
  },
  {
    id: 'claude/sonnet',
    harness: 'claude',
    model: 'sonnet',
    aliases: ['claude-sonnet-4-5', 'claude-sonnet-4', 'claude-sonnet-5'],
    prices: { input: 3.0, output: 15.0, cache: 0.3 },
    contextWindow: 200_000,
    asOf: '2027-01-02',
    source: 'https://www.anthropic.com/pricing'
  },
  {
    id: 'claude/haiku',
    harness: 'claude',
    model: 'haiku',
    aliases: ['claude-haiku-4-5', 'claude-haiku-3-5'],
    prices: { input: 1.0, output: 5.0, cache: 0.1 },
    contextWindow: 200_000,
    asOf: '2027-01-02',
    source: 'https://www.anthropic.com/pricing'
  },
  {
    id: 'codex/gpt-6.3-astra',
    harness: 'codex',
    model: 'gpt-6.3-astra',
    aliases: ['openai/gpt-6.3-astra'],
    prices: { input: 2.5, output: 10.0, cache: 0.25 },
    contextWindow: 200_000,
    asOf: '2027-01-02',
    source: 'https://openai.com/api/pricing/'
  },
  {
    id: 'pi/openai-codex/gpt-6.3-astra',
    harness: 'pi',
    model: 'openai-codex/gpt-6.3-astra',
    aliases: ['gpt-6.3-astra'],
    prices: { input: 2.5, output: 10.0, cache: 0.25 },
    contextWindow: 200_000,
    asOf: '2027-01-02',
    source: 'https://openai.com/api/pricing/'
  },
  {
    id: 'opencode/deepseek-v4.1-flash',
    harness: 'opencode',
    model: 'deepseek-v4.1-flash',
    aliases: ['deepseek/deepseek-v4.1-flash'],
    prices: { input: 0.28, output: 0.42, cache: 0.028 },
    contextWindow: 128_000,
    asOf: '2027-01-02',
    source: 'https://api-docs.deepseek.com/quick_start/pricing'
  }
] as const

export const ModelPriceLookupSources = ['chosen_model', 'reported_model', 'none'] as const

export const ModelPriceLookupSource = Schema.Literals(ModelPriceLookupSources)

export type ModelPriceLookupSource = (typeof ModelPriceLookupSource)['Type']

export const ModelPriceUnknownReasons = [
  'tokens_unknown',
  'missing_model',
  'model_uncatalogued',
  'missing_price'
] as const

export const ModelPriceUnknownReason = Schema.Literals(ModelPriceUnknownReasons)

export type ModelPriceUnknownReason = (typeof ModelPriceUnknownReason)['Type']

/** Provenance for a single resolved price field (input, output, or cache). */
export const PriceFieldSource = Schema.Struct({
  usdPerMillion: NonNegativeUsdPerMillion,
  layer: ModelPriceSourceLayer,
  overrideRevisionId: Schema.optionalKey(Id),
  catalogueVersion: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export type PriceFieldSource = (typeof PriceFieldSource)['Type']

/** Per-field resolved prices and source provenance. */
export const ResolvedPriceFields = Schema.Struct({
  input: Schema.optionalKey(PriceFieldSource),
  output: Schema.optionalKey(PriceFieldSource),
  cache: Schema.optionalKey(PriceFieldSource)
})

export type ResolvedPriceFields = (typeof ResolvedPriceFields)['Type']

/** Attribution stored on `price.usd` Signals recording lookup key and per-field source layers. */
export const PriceUsdAttribution = Schema.Struct({
  kind: Schema.Literal('price.usd'),
  lookupSource: ModelPriceLookupSource,
  harness: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  requestedModel: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  canonicalModel: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  catalogueId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  catalogueVersion: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  profileId: Schema.optionalKey(Id),
  profileRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  fields: ResolvedPriceFields,
  unknownReason: Schema.optionalKey(ModelPriceUnknownReason),
  missingClasses: Schema.optionalKey(Schema.Array(ModelPriceTokenClass))
})

export type PriceUsdAttribution = (typeof PriceUsdAttribution)['Type']

/** An active Workspace or Team price override record. */
export const ModelPriceOverride = Schema.Struct({
  id: Id,
  owner: ModelProfileOwner,
  profileId: Schema.optionalKey(Id),
  profileName: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  harness: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  model: Schema.String.check(Schema.isMinLength(1)),
  prices: ModelPriceFields,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  currentRevisionId: Id,
  createdBy: Id,
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export type ModelPriceOverride = (typeof ModelPriceOverride)['Type']

/** Immutable revision entry for a Workspace or Team price override. */
export const ModelPriceOverrideRevision = Schema.Struct({
  id: Id,
  overrideId: Id,
  owner: ModelProfileOwner,
  profileId: Schema.optionalKey(Id),
  profileName: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  harness: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  model: Schema.String.check(Schema.isMinLength(1)),
  prices: ModelPriceFields,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  createdBy: Id,
  createdAt: Timestamp
})

export type ModelPriceOverrideRevision = (typeof ModelPriceOverrideRevision)['Type']

/** An override candidate passed to the pure per-field resolver. */
export interface ModelPriceOverrideCandidate {
  readonly layer: Exclude<ModelPriceSourceLayer, 'catalogue'>
  readonly revisionId: string
  readonly prices: ModelPriceFields
}

export interface EffectiveModelPrice {
  readonly catalogueEntry?: ModelPriceCatalogueEntry | undefined
  readonly catalogueVersion: string
  readonly canonicalModel?: string | undefined
  readonly fields: ResolvedPriceFields
}

/** Resolves a `(harness, model)` pair to its shipped catalogue entry, including aliases and Antigravity effort suffixes. */
export const resolveCatalogueModelPrice = (
  harness: string | undefined,
  model: string | undefined,
  catalogue: readonly ModelPriceCatalogueEntry[] = ModelPriceCatalogue
): ModelPriceCatalogueEntry | undefined => {
  if (model === undefined) return undefined
  const rawModel = model.trim()

  if (rawModel.length === 0) return undefined
  const normalizedHarness = harness?.trim().toLowerCase()
  const lowerModel = rawModel.toLowerCase()

  const candidates =
    normalizedHarness === undefined || normalizedHarness.length === 0
      ? catalogue
      : catalogue.filter(entry => entry.harness.toLowerCase() === normalizedHarness)

  const matchExact = (target: string): ModelPriceCatalogueEntry | undefined => {
    for (const entry of candidates) {
      if (entry.model.toLowerCase() === target || entry.id.toLowerCase() === target) return entry

      if (normalizedHarness !== undefined && entry.id.toLowerCase() === `${normalizedHarness}/${target}`) return entry
    }

    return undefined
  }

  const matchAlias = (target: string): ModelPriceCatalogueEntry | undefined => {
    for (const entry of candidates) {
      if (entry.aliases.some(alias => alias.toLowerCase() === target)) return entry
    }

    return undefined
  }

  const direct = matchExact(lowerModel) ?? matchAlias(lowerModel)

  if (direct !== undefined) return direct

  if (
    (normalizedHarness === 'antigravity' || normalizedHarness === undefined) &&
    AntigravityEffortSuffixPattern.test(rawModel)
  ) {
    const stripped = rawModel.replace(AntigravityEffortSuffixPattern, '').toLowerCase()

    if (stripped.length > 0 && stripped !== lowerModel) {
      const strippedCandidates =
        normalizedHarness === 'antigravity'
          ? candidates
          : candidates.filter(entry => entry.harness.toLowerCase() === 'antigravity')

      for (const entry of strippedCandidates) {
        if (entry.model.toLowerCase() === stripped || entry.aliases.some(alias => alias.toLowerCase() === stripped)) {
          return entry
        }
      }
    }
  }

  return undefined
}

/**
 * Returns the canonical model id for storing/matching overrides:
 * uses the matched catalogue entry's `model`, or falls back to the trimmed raw model id.
 */
export const canonicalPriceModelId = (
  harness: string | undefined,
  model: string,
  catalogue: readonly ModelPriceCatalogueEntry[] = ModelPriceCatalogue
): string => resolveCatalogueModelPrice(harness, model, catalogue)?.model ?? model.trim()

/**
 * Resolves a model's context window using the priority order:
 * 1. Model Profile `contextWindow`
 * 2. Runner-reported `contextWindow`
 * 3. Shipped catalogue entry `contextWindow`
 */
export const resolveModelContextWindow = (input: {
  readonly profileContextWindow?: number | undefined
  readonly runnerContextWindow?: number | undefined
  readonly harness?: string | undefined
  readonly model?: string | undefined
  readonly catalogue?: readonly ModelPriceCatalogueEntry[] | undefined
}): number | undefined => {
  if (input.profileContextWindow !== undefined && input.profileContextWindow > 0) return input.profileContextWindow

  if (input.runnerContextWindow !== undefined && input.runnerContextWindow > 0) return input.runnerContextWindow

  const entry = resolveCatalogueModelPrice(input.harness, input.model, input.catalogue)

  return entry?.contextWindow !== undefined && entry.contextWindow > 0 ? entry.contextWindow : undefined
}

const overrideLayerPrecedence: readonly Exclude<ModelPriceSourceLayer, 'catalogue'>[] = [
  'team_profile',
  'team_model',
  'workspace_profile',
  'workspace_model'
]

/**
 * Resolves effective per-field USD-per-1M-token prices independently across layers:
 * team_profile -> team_model -> workspace_profile -> workspace_model -> catalogue.
 * `0` is a valid override value and blocks inheritance from lower layers; only `undefined` inherits.
 */
export const resolveEffectiveModelPrice = (input: {
  readonly harness?: string | undefined
  readonly model?: string | undefined
  readonly overrides: readonly ModelPriceOverrideCandidate[]
  readonly catalogue?: readonly ModelPriceCatalogueEntry[] | undefined
  readonly catalogueVersion?: string | undefined
}): EffectiveModelPrice => {
  const catalogueVersion = input.catalogueVersion ?? MODEL_PRICE_CATALOGUE_VERSION
  const catalogueEntry = resolveCatalogueModelPrice(input.harness, input.model, input.catalogue)

  const canonicalModel =
    catalogueEntry?.model ??
    (input.model === undefined || input.model.trim().length === 0 ? undefined : input.model.trim())

  const byLayer = new Map<Exclude<ModelPriceSourceLayer, 'catalogue'>, ModelPriceOverrideCandidate>()

  for (const override of input.overrides) {
    if (!byLayer.has(override.layer)) byLayer.set(override.layer, override)
  }

  const pickField = (field: ModelPriceTokenClass): PriceFieldSource | undefined => {
    for (const layer of overrideLayerPrecedence) {
      const override = byLayer.get(layer)
      const value = override?.prices[field]

      if (override !== undefined && value !== undefined && Number.isFinite(value) && value >= 0) {
        return {
          usdPerMillion: value,
          layer,
          overrideRevisionId: override.revisionId
        }
      }
    }

    const catalogueValue = catalogueEntry?.prices[field]

    if (catalogueValue !== undefined && Number.isFinite(catalogueValue) && catalogueValue >= 0) {
      return {
        usdPerMillion: catalogueValue,
        layer: 'catalogue',
        catalogueVersion
      }
    }

    return undefined
  }

  const inputField = pickField('input')
  const outputField = pickField('output')
  const cacheField = pickField('cache')

  return {
    ...(catalogueEntry === undefined ? undefined : { catalogueEntry }),
    catalogueVersion,
    ...(canonicalModel === undefined ? undefined : { canonicalModel }),
    fields: {
      ...(inputField === undefined ? undefined : { input: inputField }),
      ...(outputField === undefined ? undefined : { output: outputField }),
      ...(cacheField === undefined ? undefined : { cache: cacheField })
    }
  }
}

export type ComputedAttemptPrice =
  | {
      readonly status: 'priced'
      readonly usd: number
      readonly attribution: PriceUsdAttribution
    }
  | {
      readonly status: 'unknown'
      readonly reason: ModelPriceUnknownReason
      readonly attribution: PriceUsdAttribution
    }

/**
 * Computes an attempt's `price.usd` value from its reported token counts and effective per-field prices.
 * Returns `unknown` when tokens are unknown, no model lookup key exists, the model is uncatalogued with
 * no overrides, or any token class with non-zero tokens lacks a price after inheritance.
 */
export const computeAttemptPriceUsd = (input: {
  readonly lookupSource: ModelPriceLookupSource
  readonly harness?: string | undefined
  readonly requestedModel?: string | undefined
  readonly profileId?: string | undefined
  readonly profileRevision?: number | undefined
  readonly tokensReported: boolean | null
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly cachedTokens: number | null
  readonly effective: EffectiveModelPrice
}): ComputedAttemptPrice => {
  const baseAttribution: Omit<PriceUsdAttribution, 'unknownReason' | 'missingClasses'> = {
    kind: 'price.usd',
    lookupSource: input.lookupSource,
    ...(input.harness === undefined ? undefined : { harness: input.harness }),
    ...(input.requestedModel === undefined ? undefined : { requestedModel: input.requestedModel }),
    ...(input.effective.canonicalModel === undefined ? undefined : { canonicalModel: input.effective.canonicalModel }),
    ...(input.effective.catalogueEntry === undefined
      ? undefined
      : {
          catalogueId: input.effective.catalogueEntry.id,
          catalogueVersion: input.effective.catalogueVersion
        }),
    ...(input.profileId === undefined ? undefined : { profileId: input.profileId }),
    ...(input.profileRevision === undefined ? undefined : { profileRevision: input.profileRevision }),
    fields: input.effective.fields
  }

  const hasValidTokens =
    input.tokensReported === true &&
    input.inputTokens !== null &&
    input.outputTokens !== null &&
    input.cachedTokens !== null &&
    Number.isFinite(input.inputTokens) &&
    Number.isFinite(input.outputTokens) &&
    Number.isFinite(input.cachedTokens) &&
    input.inputTokens >= 0 &&
    input.outputTokens >= 0 &&
    input.cachedTokens >= 0

  if (!hasValidTokens) {
    return {
      status: 'unknown',
      reason: 'tokens_unknown',
      attribution: { ...baseAttribution, unknownReason: 'tokens_unknown' }
    }
  }

  if (input.requestedModel === undefined || input.requestedModel.trim().length === 0) {
    return {
      status: 'unknown',
      reason: 'missing_model',
      attribution: { ...baseAttribution, unknownReason: 'missing_model' }
    }
  }

  const hasAnyPrice =
    input.effective.fields.input !== undefined ||
    input.effective.fields.output !== undefined ||
    input.effective.fields.cache !== undefined

  if (input.effective.catalogueEntry === undefined && !hasAnyPrice) {
    return {
      status: 'unknown',
      reason: 'model_uncatalogued',
      attribution: { ...baseAttribution, unknownReason: 'model_uncatalogued' }
    }
  }

  const counts: readonly { readonly cls: ModelPriceTokenClass; readonly count: number }[] = [
    { cls: 'input', count: input.inputTokens },
    { cls: 'output', count: input.outputTokens },
    { cls: 'cache', count: input.cachedTokens }
  ]

  const missingClasses: ModelPriceTokenClass[] = []
  let totalUsd = 0

  for (const { cls, count } of counts) {
    const field = input.effective.fields[cls]

    if (count > 0 && field === undefined) {
      missingClasses.push(cls)
      continue
    }

    if (count > 0 && field !== undefined) {
      totalUsd += (count / 1_000_000) * field.usdPerMillion
    }
  }

  if (missingClasses.length > 0) {
    return {
      status: 'unknown',
      reason: 'missing_price',
      attribution: {
        ...baseAttribution,
        unknownReason: 'missing_price',
        missingClasses
      }
    }
  }

  return {
    status: 'priced',
    usd: totalUsd,
    attribution: baseAttribution
  }
}

export interface AttemptPriceLookup {
  readonly lookupSource: ModelPriceLookupSource
  readonly harness?: string | undefined
  readonly requestedModel?: string | undefined
  readonly profileId?: string | undefined
  readonly profileRevision?: number | undefined
}

/** Resolves the lookup key (harness, requested model, lookup source, and optional Profile revision) for an attempt. */
export const resolveAttemptPriceLookup = (input: {
  readonly chosenHarness?: string | undefined
  readonly chosenModel?: string | undefined
  readonly chosenCandidateSource?:
    | { readonly kind: string; readonly profileId?: string | undefined; readonly revision?: number | undefined }
    | undefined
  readonly launchHarness?: string | undefined
  readonly launchRanModel?: string | undefined
}): AttemptPriceLookup => {
  const harness =
    input.chosenHarness !== undefined && input.chosenHarness.trim().length > 0
      ? input.chosenHarness.trim()
      : input.launchHarness !== undefined && input.launchHarness.trim().length > 0
        ? input.launchHarness.trim()
        : undefined

  const profileId =
    input.chosenCandidateSource?.kind === 'profile' && input.chosenCandidateSource.profileId !== undefined
      ? input.chosenCandidateSource.profileId
      : undefined

  const profileRevision =
    profileId !== undefined && input.chosenCandidateSource?.revision !== undefined
      ? input.chosenCandidateSource.revision
      : undefined

  const chosenModel = input.chosenModel?.trim()

  if (chosenModel !== undefined && chosenModel.length > 0) {
    return {
      lookupSource: 'chosen_model',
      ...(harness === undefined ? undefined : { harness }),
      requestedModel: chosenModel,
      ...(profileId === undefined ? undefined : { profileId }),
      ...(profileRevision === undefined ? undefined : { profileRevision })
    }
  }

  const reportedModel = input.launchRanModel?.trim()

  if (reportedModel !== undefined && reportedModel.length > 0) {
    return {
      lookupSource: 'reported_model',
      ...(harness === undefined ? undefined : { harness }),
      requestedModel: reportedModel,
      ...(profileId === undefined ? undefined : { profileId }),
      ...(profileRevision === undefined ? undefined : { profileRevision })
    }
  }

  return {
    lookupSource: 'none',
    ...(harness === undefined ? undefined : { harness }),
    ...(profileId === undefined ? undefined : { profileId }),
    ...(profileRevision === undefined ? undefined : { profileRevision })
  }
}

// --- API / SDK / CLI schemas ---

export const ModelPriceListQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  harness: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)))
})

export type ModelPriceListQuery = (typeof ModelPriceListQuery)['Type']

export const ModelPriceShowQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  harness: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  profile: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)))
})

export type ModelPriceShowQuery = (typeof ModelPriceShowQuery)['Type']

export const ModelPriceHistoryQuery = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  harness: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  profile: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)))
})

export type ModelPriceHistoryQuery = (typeof ModelPriceHistoryQuery)['Type']

export const ModelPriceListItem = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  harness: Schema.String,
  model: Schema.String,
  aliases: Schema.Array(Schema.String),
  contextWindow: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  asOf: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  catalogueVersion: Schema.String,
  effective: ResolvedPriceFields,
  hasOverrides: Schema.Boolean
})

export type ModelPriceListItem = (typeof ModelPriceListItem)['Type']

export const ModelPriceList = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  catalogueVersion: Schema.String,
  items: Schema.Array(ModelPriceListItem)
})

export type ModelPriceList = (typeof ModelPriceList)['Type']

export const ModelPriceShow = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  harness: Schema.optionalKey(Schema.String),
  model: Schema.String,
  canonicalModel: Schema.String,
  profileId: Schema.optionalKey(Id),
  profileName: Schema.optionalKey(Schema.String),
  catalogueVersion: Schema.String,
  catalogue: Schema.optionalKey(ModelPriceCatalogueEntry),
  effective: ResolvedPriceFields,
  overrides: Schema.Array(ModelPriceOverride)
})

export type ModelPriceShow = (typeof ModelPriceShow)['Type']

export const ModelPriceOverrideInput = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  harness: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  profile: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  input: Schema.optionalKey(NonNegativeUsdPerMillion),
  output: Schema.optionalKey(NonNegativeUsdPerMillion),
  cache: Schema.optionalKey(NonNegativeUsdPerMillion)
}).check(
  Schema.makeFilter(value => value.input !== undefined || value.output !== undefined || value.cache !== undefined, {
    expected: 'at least one of input, output, or cache price override'
  })
)

export type ModelPriceOverrideInput = (typeof ModelPriceOverrideInput)['Type']

export const ModelPriceHistory = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  model: Schema.String,
  canonicalModel: Schema.String,
  harness: Schema.optionalKey(Schema.String),
  profileId: Schema.optionalKey(Id),
  profileName: Schema.optionalKey(Schema.String),
  items: Schema.Array(ModelPriceOverrideRevision)
})

export type ModelPriceHistory = (typeof ModelPriceHistory)['Type']
