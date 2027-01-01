import { ExperimentCreate, type Experiment } from '@kitman/core'
import { DefaultExperimentErrorRate } from '@kitman/core/browser'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import { BrowserRequestError } from './browser-request'
import {
  draftFromExperiment,
  emptyExperimentArmDraft,
  emptyExperimentDraft,
  experimentDraftPerIntervalErrorRate,
  formatErrorRateDisplay,
  formatExcludedCounts,
  formatExperimentArmSetFacts,
  formatMeasureLabel,
  formatPerIntervalDisplay,
  formatVerdictInterval,
  isExperimentAARequiredError,
  toExperimentCreatePayload,
  toExperimentUpdatePayload,
  validateExperimentDraft
} from './experiments'

const decodeExperimentCreate = Schema.decodeUnknownSync(ExperimentCreate)

const baseExperiment: Experiment = {
  id: 'exp-1',
  owner: { workspaceId: 'ws-1' },
  name: 'Reviewer replay',
  match: { agent: 'reviewer', role: 'reviewer' },
  arms: [
    { name: 'control', set: { candidates: ['sonnet'] } },
    { name: 'challenger', set: { candidates: ['opus'] } }
  ],
  baseline: 'control',
  design: 'replay',
  sample: { since: '2026-12-01T00:00:00.000Z', until: '2026-12-15T00:00:00.000Z', limit: 25 },
  unit: 'step',
  measure: { signals: ['latency.ms', 'tokens.input'] },
  errorRate: 0.05,
  stop: 'auto',
  status: 'draft',
  revision: 1,
  createdBy: 'user-1',
  createdAt: '2026-12-20T10:00:00.000Z',
  updatedAt: '2026-12-20T10:00:00.000Z'
}

describe('experiment web helpers (KIT-844)', () => {
  test('defaults errorRate to 0.05 (5%) and computes Bonferroni perInterval errorRate / (m * k)', () => {
    const draft = emptyExperimentDraft()

    expect(draft.errorRate).toBe(String(DefaultExperimentErrorRate))
    expect(formatErrorRateDisplay(0.05)).toBe('5% (0.05)')

    // 1 measure, 1 challenger -> 0.05
    expect(experimentDraftPerIntervalErrorRate(draft)).toBeCloseTo(0.05)

    // 2 measures, 1 challenger -> 0.025 (half)
    draft.signals = ['latency.ms', 'tokens.input']
    expect(experimentDraftPerIntervalErrorRate(draft)).toBeCloseTo(0.025)
    expect(formatPerIntervalDisplay(experimentDraftPerIntervalErrorRate(draft))).toBe('2.5% (0.025)')

    // 2 measures + quality (3 total), 2 challengers (3 arms) -> 0.06 / 6 = 0.01
    draft.errorRate = '0.06'
    draft.quality = 'finding_fates'
    draft.arms.push(emptyExperimentArmDraft('challenger-2'))
    expect(experimentDraftPerIntervalErrorRate(draft)).toBeCloseTo(0.01)
  })

  test('refuses errorRate of 0, 1, negatives, values above 1, and empty string', () => {
    for (const invalid of ['0', '1', '-0.05', '1.2', '', 'abc']) {
      const draft = emptyExperimentDraft()

      draft.name = 'Bad rate'
      draft.sample.since = '2026-12-01T00:00:00.000Z'
      draft.errorRate = invalid
      expect(validateExperimentDraft(draft).errorRate).toContain('strictly between 0 and 1')
    }

    const valid = emptyExperimentDraft()

    valid.name = 'Good rate'
    valid.sample.since = '2026-12-01T00:00:00.000Z'
    valid.errorRate = '0.1'
    expect(validateExperimentDraft(valid)).toEqual({})
  })

  test('validates replay sample window and limit', () => {
    const draft = emptyExperimentDraft()

    draft.name = 'Replay test'
    draft.sample = { since: '', until: '', limit: '10' }
    expect(validateExperimentDraft(draft).sample).toContain('start timestamp')

    draft.sample = { since: '2026-12-10T00:00:00.000Z', until: '2026-12-01T00:00:00.000Z', limit: '10' }
    expect(validateExperimentDraft(draft).sample).toContain('greater than or equal to sample.since')

    draft.sample = { since: '2026-12-01T00:00:00.000Z', until: '', limit: '0' }
    expect(validateExperimentDraft(draft).sample).toContain('limit of at least 1')

    draft.design = 'paired'
    draft.sample = { since: '', until: '', limit: '' }
    expect(validateExperimentDraft(draft).sample).toBeUndefined()
  })

  test('round-trips through draftFromExperiment and serializes schema-valid ExperimentCreate/Update', () => {
    const draft = draftFromExperiment(baseExperiment)

    expect(draft.name).toBe('Reviewer replay')
    expect(draft.errorRate).toBe('0.05')
    expect(draft.signals).toEqual(['latency.ms', 'tokens.input'])
    expect(draft.sample).toEqual({
      since: '2026-12-01T00:00:00.000Z',
      until: '2026-12-15T00:00:00.000Z',
      limit: '25'
    })

    const created = toExperimentCreatePayload(draft, 'team-1')

    expect(() => decodeExperimentCreate(created)).not.toThrow()
    expect(created).toEqual({
      teamId: 'team-1',
      name: 'Reviewer replay',
      match: { agent: 'reviewer', role: 'reviewer' },
      arms: [
        { name: 'control', set: { candidates: ['sonnet'] } },
        { name: 'challenger', set: { candidates: ['opus'] } }
      ],
      baseline: 'control',
      design: 'replay',
      sample: { since: '2026-12-01T00:00:00.000Z', until: '2026-12-15T00:00:00.000Z', limit: 25 },
      unit: 'step',
      measure: { signals: ['latency.ms', 'tokens.input'] },
      errorRate: 0.05,
      stop: 'auto'
    })

    draft.design = 'shadow'
    expect(toExperimentUpdatePayload(draft).sample).toBeNull()
  })

  test('detects experiment_aa_required errors cleanly from KitmanClientError and raw payloads', () => {
    const sdkError = new BrowserRequestError('startExperiment', 'http', {
      status: 409,
      cause: new KitmanClientError({
        operation: 'startExperiment',
        message: 'A/A required',
        status: 409,
        code: 'experiment_aa_required',
        responseMessage: 'Cannot start quality A/B Experiment until an A/A Experiment has concluded.'
      })
    })

    expect(isExperimentAARequiredError(sdkError)).toBe(true)

    const otherError = new BrowserRequestError('startExperiment', 'http', {
      status: 409,
      cause: new KitmanClientError({
        operation: 'startExperiment',
        message: 'Overlap',
        status: 409,
        code: 'experiment_overlap',
        responseMessage: 'Overlaps another running Experiment.'
      })
    })

    expect(isExperimentAARequiredError(otherError)).toBe(false)
  })

  test('formats verdict intervals, excluded counts, arm sets, and measure labels without calling tokens cost', () => {
    expect(formatMeasureLabel('tokens.input')).toBe('tokens.input')
    expect(formatMeasureLabel('holds.hit')).toBe('holds.hit (quota)')
    expect(formatMeasureLabel('finding_fates')).toBe('Finding fates (quality)')
    expect(formatVerdictInterval({ low: -0.12345, high: 0.45678 })).toBe('[-0.1235, 0.4568]')
    expect(formatExcludedCounts({ incomplete: 1, armUnavailable: 2, skipped: 3, missingData: 4, total: 10 })).toBe(
      '10 (incomplete=1, arm_unavailable=2, skipped=3, missing=4)'
    )
    expect(formatExperimentArmSetFacts({ classifierRevision: 2, neighbourExamples: 'on' })).toEqual([
      { label: 'Classifier revision', value: 'r2' },
      { label: 'Neighbour examples', value: 'on' }
    ])
    expect(formatExperimentArmSetFacts({ mode: 'hybrid' })).toEqual([{ label: 'Similar mode', value: 'hybrid' }])
  })
})
