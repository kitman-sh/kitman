import type { ModelPriceOverride, ModelPriceOverrideRevision, ModelPriceShow } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  dedupeOverrides,
  draftFromPriceTarget,
  emptyModelPriceDraft,
  formatUsdPerMillion,
  isOverrideEditableInOwner,
  isSafeHttpUrl,
  modelPriceLayerLabel,
  modelPriceSourceLabel,
  parseUsdPerMillion,
  resolveInheritedModelPrices,
  sortPriceRevisionsNewestFirst,
  toModelPriceOverridePayload,
  validateModelPriceDraft
} from './model-prices'

describe('model-prices helpers', () => {
  test('formats USD per 1M tokens and labels source layers', () => {
    expect(formatUsdPerMillion(undefined)).toBe('—')
    expect(formatUsdPerMillion(0)).toBe('$0.00')
    expect(formatUsdPerMillion(5)).toBe('$5.00')
    expect(formatUsdPerMillion(0.28)).toBe('$0.28')
    expect(formatUsdPerMillion(0.028)).toBe('$0.028')
    expect(formatUsdPerMillion(0.0025)).toBe('$0.0025')

    expect(modelPriceLayerLabel('team_profile')).toBe('Team Profile')
    expect(modelPriceLayerLabel('team_model')).toBe('Team model')
    expect(modelPriceLayerLabel('workspace_profile')).toBe('Workspace Profile')
    expect(modelPriceLayerLabel('workspace_model')).toBe('Workspace model')
    expect(modelPriceLayerLabel('catalogue')).toBe('Catalogue')
  })

  test('checks URL safety for catalogue source links', () => {
    expect(isSafeHttpUrl('https://www.anthropic.com/pricing')).toBe(true)
    expect(isSafeHttpUrl('http://example.com/pricing')).toBe(true)
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeHttpUrl(undefined)).toBe(false)
    expect(modelPriceSourceLabel('https://www.anthropic.com/pricing')).toBe('www.anthropic.com')
    expect(modelPriceSourceLabel('internal-doc')).toBe('internal-doc')
  })

  test('parses non-negative USD values including zero and rejects invalid inputs', () => {
    expect(parseUsdPerMillion('')).toEqual({ valid: true, value: undefined })
    expect(parseUsdPerMillion(null)).toEqual({ valid: true, value: undefined })
    expect(parseUsdPerMillion('0')).toEqual({ valid: true, value: 0 })
    expect(parseUsdPerMillion(0)).toEqual({ valid: true, value: 0 })
    expect(parseUsdPerMillion('3.75')).toEqual({ valid: true, value: 3.75 })
    expect(parseUsdPerMillion('.5')).toEqual({ valid: true, value: 0.5 })
    expect(parseUsdPerMillion('1e-7')).toEqual({ valid: true, value: 1e-7 })
    expect(parseUsdPerMillion('2.5E2')).toEqual({ valid: true, value: 250 })
    expect(parseUsdPerMillion('.5e-2')).toEqual({ valid: true, value: 0.005 })
    expect(parseUsdPerMillion('-1').valid).toBe(false)
    expect(parseUsdPerMillion('-1e-7').valid).toBe(false)
    expect(parseUsdPerMillion('1e9999').valid).toBe(false)
    expect(parseUsdPerMillion('Infinity').valid).toBe(false)
    expect(parseUsdPerMillion('NaN').valid).toBe(false)
    expect(parseUsdPerMillion('abc').valid).toBe(false)
    expect(parseUsdPerMillion(Number.NaN).valid).toBe(false)
  })

  test('resolves inherited prices from strictly lower override layers before catalogue', () => {
    const wsModel: ModelPriceOverride = {
      id: 'ov-ws-model',
      owner: { workspaceId: 'ws-1' },
      harness: 'claude',
      model: 'opus',
      prices: { input: 4, cache: 0.4 },
      revision: 1,
      currentRevisionId: 'rev-wm',
      createdBy: 'user-1',
      createdAt: '2027-01-01T10:00:00.000Z',
      updatedAt: '2027-01-01T10:00:00.000Z'
    }

    const wsProfile: ModelPriceOverride = {
      id: 'ov-ws-prof',
      owner: { workspaceId: 'ws-1' },
      profileId: 'prof-1',
      profileName: 'opus-main',
      harness: 'claude',
      model: 'opus',
      prices: { input: 3.5 },
      revision: 1,
      currentRevisionId: 'rev-wp',
      createdBy: 'user-1',
      createdAt: '2027-01-01T11:00:00.000Z',
      updatedAt: '2027-01-01T11:00:00.000Z'
    }

    const teamModel: ModelPriceOverride = {
      id: 'ov-team-model',
      owner: { workspaceId: 'ws-1', teamId: 'team-1' },
      harness: 'claude',
      model: 'opus',
      prices: { input: 2, output: 15 },
      revision: 1,
      currentRevisionId: 'rev-tm',
      createdBy: 'user-1',
      createdAt: '2027-01-01T12:00:00.000Z',
      updatedAt: '2027-01-01T12:00:00.000Z'
    }

    const teamProfile: ModelPriceOverride = {
      id: 'ov-team-prof',
      owner: { workspaceId: 'ws-1', teamId: 'team-1' },
      profileId: 'prof-1',
      profileName: 'opus-main',
      harness: 'claude',
      model: 'opus',
      prices: { input: 0 },
      revision: 1,
      currentRevisionId: 'rev-tp',
      createdBy: 'user-1',
      createdAt: '2027-01-01T13:00:00.000Z',
      updatedAt: '2027-01-01T13:00:00.000Z'
    }

    const catalogue = { input: 5, output: 25, cache: 0.5 }
    const all = [teamProfile, teamModel, wsProfile, wsModel]

    expect(
      resolveInheritedModelPrices({
        model: 'opus',
        harness: 'claude',
        targetLayer: 'team_profile',
        overrides: all,
        cataloguePrices: catalogue
      })
    ).toEqual({ input: 2, output: 15, cache: 0.4 })

    expect(
      resolveInheritedModelPrices({
        model: 'opus',
        harness: 'claude',
        targetLayer: 'team_model',
        overrides: all,
        cataloguePrices: catalogue
      })
    ).toEqual({ input: 4, output: 25, cache: 0.4 })

    expect(
      resolveInheritedModelPrices({
        model: 'opus',
        harness: 'claude',
        targetLayer: 'workspace_profile',
        overrides: all,
        cataloguePrices: catalogue
      })
    ).toEqual({ input: 4, output: 25, cache: 0.4 })

    expect(
      resolveInheritedModelPrices({
        model: 'opus',
        harness: 'claude',
        targetLayer: 'workspace_model',
        overrides: all,
        cataloguePrices: catalogue
      })
    ).toEqual({ input: 5, output: 25, cache: 0.5 })
  })

  test('validates drafts and builds override payloads omitting cleared fields', () => {
    expect(validateModelPriceDraft(emptyModelPriceDraft())).toMatchObject({
      model: expect.stringContaining('model'),
      form: expect.stringContaining('at least one price field')
    })

    const draft = {
      model: 'opus',
      harness: 'claude',
      profile: 'opus-team',
      input: '0',
      output: '',
      cache: '0.2'
    }

    expect(validateModelPriceDraft(draft)).toEqual({})
    expect(toModelPriceOverridePayload(draft, 'team-1')).toEqual({
      teamId: 'team-1',
      harness: 'claude',
      profile: 'opus-team',
      input: 0,
      cache: 0.2
    })
  })

  test('hydrates drafts from existing override targets and checks owner editability', () => {
    const workspaceOverride: ModelPriceOverride = {
      id: 'ov-ws',
      owner: { workspaceId: 'ws-1' },
      harness: 'claude',
      model: 'opus',
      prices: { input: 4, cache: 0.4 },
      revision: 1,
      currentRevisionId: 'rev-1',
      createdBy: 'user-1',
      createdAt: '2027-01-01T10:00:00.000Z',
      updatedAt: '2027-01-01T10:00:00.000Z'
    }

    expect(draftFromPriceTarget({ model: 'opus', override: workspaceOverride })).toEqual({
      model: 'opus',
      harness: 'claude',
      profile: '',
      input: '4',
      output: '',
      cache: '0.4'
    })
    expect(isOverrideEditableInOwner(workspaceOverride, '')).toBe(true)
    expect(isOverrideEditableInOwner(workspaceOverride, 'team-1')).toBe(false)
  })

  test('deduplicates active overrides and sorts revisions newest first', () => {
    const ovTeam: ModelPriceOverride = {
      id: 'ov-team',
      owner: { workspaceId: 'ws-1', teamId: 'team-1' },
      profileId: 'prof-1',
      profileName: 'fast',
      harness: 'claude',
      model: 'sonnet',
      prices: { input: 0 },
      revision: 1,
      currentRevisionId: 'rev-t1',
      createdBy: 'user-1',
      createdAt: '2027-01-02T10:00:00.000Z',
      updatedAt: '2027-01-02T10:00:00.000Z'
    }

    const ovWs: ModelPriceOverride = {
      id: 'ov-ws',
      owner: { workspaceId: 'ws-1' },
      harness: 'claude',
      model: 'opus',
      prices: { output: 20 },
      revision: 2,
      currentRevisionId: 'rev-w2',
      createdBy: 'user-1',
      createdAt: '2027-01-02T09:00:00.000Z',
      updatedAt: '2027-01-02T09:00:00.000Z'
    }

    const show: ModelPriceShow = {
      workspaceId: 'ws-1',
      model: 'opus',
      canonicalModel: 'opus',
      catalogueVersion: '2027-01-02.1',
      effective: {},
      overrides: [ovWs, ovTeam]
    }

    expect(dedupeOverrides([show, show]).map(item => item.id)).toEqual(['ov-team', 'ov-ws'])

    const revisions: ModelPriceOverrideRevision[] = [
      {
        id: 'rev-1',
        overrideId: 'ov-ws',
        owner: { workspaceId: 'ws-1' },
        model: 'opus',
        prices: { input: 4 },
        revision: 1,
        createdBy: 'user-1',
        createdAt: '2027-01-01T10:00:00.000Z'
      },
      {
        id: 'rev-2',
        overrideId: 'ov-ws',
        owner: { workspaceId: 'ws-1' },
        model: 'opus',
        prices: { input: 0, output: 18 },
        revision: 2,
        createdBy: 'user-1',
        createdAt: '2027-01-02T10:00:00.000Z'
      }
    ]

    expect(sortPriceRevisionsNewestFirst(revisions).map(item => item.revision)).toEqual([2, 1])
  })
})
