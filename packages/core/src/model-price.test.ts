import { describe, expect, it } from '@effect/vitest'
import {
  computeAttemptPriceUsd,
  MODEL_PRICE_CATALOGUE_VERSION,
  ModelPriceCatalogue,
  resolveAttemptPriceLookup,
  resolveCatalogueModelPrice,
  resolveEffectiveModelPrice,
  resolveModelContextWindow,
  type ModelPriceCatalogueEntry
} from './model-price'

describe('model-price catalogue and resolution', () => {
  it('computes price.usd from catalogue prices and records catalogue version (AC #1)', () => {
    const effective = resolveEffectiveModelPrice({
      harness: 'antigravity',
      model: 'gemini-4-neon',
      overrides: []
    })

    expect(effective.catalogueEntry?.id).toBe('antigravity/gemini-4-neon')
    expect(effective.catalogueVersion).toBe(MODEL_PRICE_CATALOGUE_VERSION)

    const result = computeAttemptPriceUsd({
      lookupSource: 'chosen_model',
      harness: 'antigravity',
      requestedModel: 'gemini-4-neon',
      tokensReported: true,
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cachedTokens: 2_000_000,
      effective
    })

    expect(result.status).toBe('priced')

    if (result.status !== 'priced') return
    // gemini-4-neon: $2/1M input + $12/1M output + $0.2/1M cache
    expect(result.usd).toBeCloseTo(2.0 + 6.0 + 0.4, 10)
    expect(result.attribution.catalogueVersion).toBe(MODEL_PRICE_CATALOGUE_VERSION)
    expect(result.attribution.fields.input).toEqual({
      usdPerMillion: 2.0,
      layer: 'catalogue',
      catalogueVersion: MODEL_PRICE_CATALOGUE_VERSION
    })
    expect(result.attribution.fields.output?.layer).toBe('catalogue')
    expect(result.attribution.fields.cache?.layer).toBe('catalogue')
  })

  it('inherits omitted fields independently across layers and allows 0 overrides (AC #2)', () => {
    const effective = resolveEffectiveModelPrice({
      harness: 'antigravity',
      model: 'gemini-4-neon',
      overrides: [
        { layer: 'team_model', revisionId: 'rev-team-model', prices: { output: 7.5 } },
        { layer: 'workspace_profile', revisionId: 'rev-ws-prof', prices: { input: 0, output: 11, cache: 0.15 } },
        { layer: 'workspace_model', revisionId: 'rev-ws-model', prices: { input: 4, output: 20, cache: 0.5 } }
      ]
    })

    expect(effective.fields).toEqual({
      input: { usdPerMillion: 0, layer: 'workspace_profile', overrideRevisionId: 'rev-ws-prof' },
      output: { usdPerMillion: 7.5, layer: 'team_model', overrideRevisionId: 'rev-team-model' },
      cache: { usdPerMillion: 0.15, layer: 'workspace_profile', overrideRevisionId: 'rev-ws-prof' }
    })

    const computed = computeAttemptPriceUsd({
      lookupSource: 'chosen_model',
      harness: 'antigravity',
      requestedModel: 'gemini-4-neon',
      profileId: 'prof-1',
      profileRevision: 2,
      tokensReported: true,
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cachedTokens: 1_000_000,
      effective
    })

    expect(computed.status).toBe('priced')

    if (computed.status !== 'priced') return
    expect(computed.usd).toBeCloseTo(7.65, 10)
    expect(computed.attribution.fields.input?.usdPerMillion).toBe(0)
    expect(computed.attribution.fields.input?.overrideRevisionId).toBe('rev-ws-prof')
    expect(computed.attribution.fields.output?.overrideRevisionId).toBe('rev-team-model')
    expect(computed.attribution.fields.cache?.overrideRevisionId).toBe('rev-ws-prof')
  })

  it('gives 0 total when all non-zero token classes are overridden to 0 (subscription)', () => {
    const effective = resolveEffectiveModelPrice({
      harness: 'claude',
      model: 'opus',
      overrides: [{ layer: 'team_profile', revisionId: 'rev-sub', prices: { input: 0, output: 0, cache: 0 } }]
    })

    const computed = computeAttemptPriceUsd({
      lookupSource: 'chosen_model',
      harness: 'claude',
      requestedModel: 'opus',
      tokensReported: true,
      inputTokens: 250_000,
      outputTokens: 50_000,
      cachedTokens: 100_000,
      effective
    })

    expect(computed.status).toBe('priced')

    if (computed.status !== 'priced') return
    expect(computed.usd).toBe(0)
    expect(computed.attribution.fields.input?.layer).toBe('team_profile')
    expect(computed.attribution.fields.input?.overrideRevisionId).toBe('rev-sub')
  })

  it('returns unknown for uncatalogued models, unknown tokens, or non-zero tokens without a price (AC #3)', () => {
    const uncatalogued = computeAttemptPriceUsd({
      lookupSource: 'chosen_model',
      harness: 'codex',
      requestedModel: 'mystery-model-999',
      tokensReported: true,
      inputTokens: 1000,
      outputTokens: 500,
      cachedTokens: 0,
      effective: resolveEffectiveModelPrice({
        harness: 'codex',
        model: 'mystery-model-999',
        overrides: []
      })
    })

    expect(uncatalogued).toMatchObject({
      status: 'unknown',
      reason: 'model_uncatalogued'
    })

    const partialCatalogue: readonly ModelPriceCatalogueEntry[] = [
      {
        id: 'codex/no-cache-price',
        harness: 'codex',
        model: 'no-cache-price',
        aliases: [],
        prices: { input: 2, output: 8 },
        asOf: '2027-01-02',
        source: 'https://example.test/pricing'
      }
    ]

    const missingCache = computeAttemptPriceUsd({
      lookupSource: 'chosen_model',
      harness: 'codex',
      requestedModel: 'no-cache-price',
      tokensReported: true,
      inputTokens: 100_000,
      outputTokens: 50_000,
      cachedTokens: 10_000,
      effective: resolveEffectiveModelPrice({
        harness: 'codex',
        model: 'no-cache-price',
        overrides: [],
        catalogue: partialCatalogue
      })
    })

    expect(missingCache).toMatchObject({
      status: 'unknown',
      reason: 'missing_price',
      attribution: {
        missingClasses: ['cache'],
        fields: {
          input: { usdPerMillion: 2 },
          output: { usdPerMillion: 8 }
        }
      }
    })

    // Zero cache tokens with no cache price is still priced cleanly.
    const zeroCache = computeAttemptPriceUsd({
      lookupSource: 'chosen_model',
      harness: 'codex',
      requestedModel: 'no-cache-price',
      tokensReported: true,
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cachedTokens: 0,
      effective: resolveEffectiveModelPrice({
        harness: 'codex',
        model: 'no-cache-price',
        overrides: [],
        catalogue: partialCatalogue
      })
    })

    expect(zeroCache.status).toBe('priced')
    expect(zeroCache.status === 'priced' ? zeroCache.usd : Number.NaN).toBeCloseTo(6.0, 10)

    const unknownTokens = computeAttemptPriceUsd({
      lookupSource: 'chosen_model',
      harness: 'claude',
      requestedModel: 'opus',
      tokensReported: false,
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      effective: resolveEffectiveModelPrice({ harness: 'claude', model: 'opus', overrides: [] })
    })

    expect(unknownTokens).toMatchObject({
      status: 'unknown',
      reason: 'tokens_unknown'
    })
  })

  it('falls back to reported model when choice named no model (AC #3)', () => {
    const lookup = resolveAttemptPriceLookup({
      chosenHarness: 'claude',
      chosenModel: undefined,
      launchHarness: 'claude',
      launchRanModel: 'claude-sonnet-4-5'
    })

    expect(lookup).toEqual({
      lookupSource: 'reported_model',
      harness: 'claude',
      requestedModel: 'claude-sonnet-4-5'
    })

    const entry = resolveCatalogueModelPrice(lookup.harness, lookup.requestedModel)

    expect(entry?.id).toBe('claude/sonnet')
  })

  it('resolves Antigravity effort-suffixed ids and Pi provider/model ids (AC #4)', () => {
    for (const suffix of ['low', 'medium', 'high', 'xhigh']) {
      expect(resolveCatalogueModelPrice('antigravity', `gemini-4-neon-${suffix}`)?.id).toBe('antigravity/gemini-4-neon')
      expect(resolveCatalogueModelPrice('antigravity', `claude-opus-5-5-${suffix}`)?.id).toBe(
        'antigravity/claude-opus-5-5'
      )
    }

    expect(resolveCatalogueModelPrice('pi', 'openai-codex/gpt-6.3-astra')?.id).toBe('pi/openai-codex/gpt-6.3-astra')
    expect(resolveCatalogueModelPrice('pi', 'gpt-6.3-astra')?.id).toBe('pi/openai-codex/gpt-6.3-astra')
    expect(ModelPriceCatalogue.every(entry => entry.asOf.length === 10 && entry.source.length > 0)).toBe(true)
  })

  it('resolves context windows in priority order: Profile -> Runner -> catalogue (AC #5)', () => {
    expect(
      resolveModelContextWindow({
        profileContextWindow: 64_000,
        runnerContextWindow: 128_000,
        harness: 'antigravity',
        model: 'gemini-4-neon-high'
      })
    ).toBe(64_000)

    expect(
      resolveModelContextWindow({
        profileContextWindow: undefined,
        runnerContextWindow: 128_000,
        harness: 'antigravity',
        model: 'gemini-4-neon-high'
      })
    ).toBe(128_000)

    expect(
      resolveModelContextWindow({
        profileContextWindow: undefined,
        runnerContextWindow: undefined,
        harness: 'antigravity',
        model: 'gemini-4-neon-high'
      })
    ).toBe(1_000_000)

    expect(
      resolveModelContextWindow({
        profileContextWindow: undefined,
        runnerContextWindow: undefined,
        harness: 'codex',
        model: 'unknown-model'
      })
    ).toBeUndefined()
  })
})
