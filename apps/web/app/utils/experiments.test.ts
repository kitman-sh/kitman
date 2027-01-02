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
  emptyExperimentGuardrailDraft,
  experimentDraftPerIntervalErrorRate,
  experimentDraftShareTotal,
  experimentGuardrailSignalOptions,
  formatErrorRateDisplay,
  formatExcludedCounts,
  formatExperimentArmSetFacts,
  formatExperimentTrafficSummary,
  formatExperimentVetoSummary,
  formatMeasureLabel,
  formatPerIntervalDisplay,
  formatVerdictInterval,
  isCanaryAtLastStep,
  isExperimentAARequiredError,
  parseCanaryStepsInput,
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

  test('offers only allowed guardrail Signals (no failed.reason, finding.fate, or price.usd)', () => {
    const signals = experimentGuardrailSignalOptions.map(option => option.value)

    expect(signals).toContain('served')
    expect(signals).toContain('latency.ms')
    expect(signals).toContain('attempts.to_serve')
    expect(signals).toContain('holds.hit')
    expect(signals).toContain('tokens.input')
    expect(signals).toContain('tokens.output')
    expect(signals).toContain('tokens.cache')
    expect(signals).not.toContain('failed.reason')
    expect(signals).not.toContain('finding.fate')
    expect(signals).not.toContain('price.usd')
  })

  test('validates split shares, canary steps, required guardrail margins, and rejects measure.quality', () => {
    // Split shares must be integers >= 1 summing to 100
    const split = emptyExperimentDraft()
    const [splitArm0, splitArm1] = split.arms

    if (!splitArm0 || !splitArm1) throw new Error('expected two default arms')

    split.name = 'Split test'
    split.design = 'split'
    splitArm0.share = '70'
    splitArm1.share = '20'
    split.guardrails = [emptyExperimentGuardrailDraft('served', '0.05')]
    expect(experimentDraftShareTotal(split)).toBe(90)
    expect(validateExperimentDraft(split).shares).toContain('sum to 100')

    splitArm1.share = '30'
    expect(experimentDraftShareTotal(split)).toBe(100)
    expect(validateExperimentDraft(split)).toEqual({})

    // Zero or negative shares must not compute a share total (so badge stays non-success)
    for (const invalidShare of ['0', 0, '-5', -5]) {
      splitArm0.share = invalidShare
      splitArm1.share = invalidShare === '-5' || invalidShare === -5 ? 105 : 100
      expect(experimentDraftShareTotal(split)).toBeNull()
    }

    splitArm0.share = '70'
    splitArm1.share = '30'

    const splitPayload = toExperimentCreatePayload(split)

    expect(() => decodeExperimentCreate(splitPayload)).not.toThrow()
    expect(splitPayload.shares).toEqual({ control: 70, challenger: 30 })
    expect(splitPayload.guardrails).toEqual([{ signal: 'served', margin: 0.05 }])

    // Reject measure.quality on split/canary
    split.quality = 'finding_fates'
    expect(validateExperimentDraft(split).measure).toContain('finding_fates')

    // Canary steps and required margin
    const canary = emptyExperimentDraft()
    const guardrail = emptyExperimentGuardrailDraft('served', '')

    canary.name = 'Canary test'
    canary.design = 'canary'
    canary.stepsText = '5, 25, 100'
    canary.guardrails = [guardrail]
    expect(validateExperimentDraft(canary).guardrails).toBeDefined()
    expect(validateExperimentDraft(canary).guardrailErrors?.[guardrail.key]).toContain('requires a margin')

    // Boolean margin must be in [0, 1); numeric margin must be in [0, 0.5)
    guardrail.margin = '1'
    expect(validateExperimentDraft(canary).guardrailErrors?.[guardrail.key]).toContain('[0, 1)')

    guardrail.signal = 'latency.ms'
    guardrail.margin = '0.5'
    expect(validateExperimentDraft(canary).guardrailErrors?.[guardrail.key]).toContain('[0, 0.5)')

    guardrail.margin = '0.1'
    canary.stepsText = '25, 10'
    expect(validateExperimentDraft(canary).steps).toContain('strictly increasing')

    canary.stepsText = '5, 25, 100'
    expect(parseCanaryStepsInput('5, 25, 100')).toEqual({ steps: [5, 25, 100] })
    expect(validateExperimentDraft(canary)).toEqual({})

    // Canary requires exactly 2 arms
    canary.arms.push(emptyExperimentArmDraft('challenger-2'))
    expect(validateExperimentDraft(canary).steps).toContain('exactly 2 arms')
    canary.arms.pop()

    const canaryPayload = toExperimentCreatePayload(canary)

    expect(() => decodeExperimentCreate(canaryPayload)).not.toThrow()
    expect(canaryPayload.steps).toEqual([5, 25, 100])
    expect(canaryPayload.guardrails).toEqual([{ signal: 'latency.ms', margin: 0.1 }])

    // Switching away from canary clears steps and guardrails on update
    canary.design = 'paired'
    expect(toExperimentUpdatePayload(canary).steps).toBeNull()
    expect(toExperimentUpdatePayload(canary).guardrails).toBeNull()
    expect(toExperimentUpdatePayload(canary).shares).toBeNull()
  })

  test('round-trips split/canary drafts and formats traffic and veto summaries', () => {
    const veto = {
      signal: 'served',
      margin: 0.05,
      challenger: 'challenger',
      baseline: 'control',
      interval: { low: -0.25, high: -0.08 },
      nPairs: 14,
      errorRate: 0.05,
      stepIndex: 1,
      vetoedAt: '2026-12-21T10:00:00.000Z'
    }

    const canaryExp: Experiment = {
      ...baseExperiment,
      design: 'canary',
      sample: undefined,
      steps: [5, 25, 100],
      currentStepIndex: 1,
      guardrails: [{ signal: 'served', margin: 0.05 }],
      measure: { signals: ['latency.ms'] },
      veto
    }

    const draft = draftFromExperiment(canaryExp)

    expect(draft.stepsText).toBe('5, 25, 100')
    expect(draft.guardrails.map(row => ({ signal: row.signal, margin: row.margin }))).toEqual([
      { signal: 'served', margin: '0.05' }
    ])
    expect(isCanaryAtLastStep(canaryExp)).toBe(false)
    expect(isCanaryAtLastStep({ ...canaryExp, currentStepIndex: 2 })).toBe(true)
    expect(formatExperimentTrafficSummary(canaryExp)).toBe('Step 2/3 (25%) · control 75% / challenger 25%')
    expect(formatExperimentVetoSummary(veto)).toContain('served (margin 0.05)')
    expect(formatExperimentVetoSummary(veto)).toContain('[-0.2500, -0.0800]')
  })
})
