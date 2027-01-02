import { describe, expect, it } from '@effect/vitest'
import * as Schema from 'effect/Schema'
import { explainChoiceRecord } from './choice-explanation'
import {
  ExperimentAdvanceInput,
  ExperimentCreate,
  experimentCurrentShares,
  experimentGuardrailSignalKind,
  ExperimentUpdate,
  validateExperimentCanarySteps,
  validateExperimentGuardrail,
  validateExperimentGuardrails,
  validateExperimentMeasureForDesign,
  validateExperimentShares,
  validateExperimentTrafficConfig
} from './experiment'
import { experimentGuardrailErrorRate, guardrailVetoThreshold, isGuardrailVetoed } from './experiment-verdict'
import { renderNotification } from './notification'

const twoArms = [
  { name: 'baseline', set: { candidates: [{ harness: 'claude', model: 'claude-sonnet-4-5' }] } },
  { name: 'challenger', set: { candidates: [{ harness: 'codex', model: 'gpt-5' }] } }
] as const

const threeArms = [...twoArms, { name: 'third', set: { candidates: [{ harness: 'pi', model: 'pi-1' }] } }] as const

describe('split shares validation', () => {
  it('accepts valid integer shares summing to 100', () => {
    expect(validateExperimentShares('split', twoArms, { baseline: 80, challenger: 20 })).toBeUndefined()
    expect(validateExperimentShares('split', threeArms, { baseline: 50, challenger: 30, third: 20 })).toBeUndefined()
  })

  it('refuses missing shares, missing arm, unknown arm, 0 share, non-integer, and wrong sum', () => {
    expect(validateExperimentShares('split', twoArms, undefined)).toMatch(/shares is required/)
    expect(validateExperimentShares('split', twoArms, { baseline: 100 })).toMatch(/missing arm "challenger"/)
    expect(validateExperimentShares('split', twoArms, { baseline: 50, challenger: 30, extra: 20 })).toMatch(
      /unknown arm "extra"/
    )
    expect(validateExperimentShares('split', twoArms, { baseline: 100, challenger: 0 })).toMatch(/>= 1/)
    expect(validateExperimentShares('split', twoArms, { baseline: 80.5, challenger: 19.5 })).toMatch(/integer/)
    expect(validateExperimentShares('split', twoArms, { baseline: 70, challenger: 20 })).toMatch(/sum to 100/)
    expect(validateExperimentShares('paired', twoArms, { baseline: 80, challenger: 20 })).toMatch(/only allowed/)
  })
})

describe('canary steps validation', () => {
  it('accepts exactly two arms with non-empty strictly increasing steps in [1, 100]', () => {
    expect(validateExperimentCanarySteps('canary', twoArms, [1, 10, 50, 100])).toBeUndefined()
    expect(validateExperimentCanarySteps('canary', twoArms, [25])).toBeUndefined()
  })

  it('refuses three arms, missing/empty steps, non-increasing steps, and out-of-range steps', () => {
    expect(validateExperimentCanarySteps('canary', threeArms, [10, 50])).toMatch(/exactly 2 arms/)
    expect(validateExperimentCanarySteps('canary', twoArms, undefined)).toMatch(/steps is required/)
    expect(validateExperimentCanarySteps('canary', twoArms, [])).toMatch(/non-empty/)
    expect(validateExperimentCanarySteps('canary', twoArms, [20, 20])).toMatch(/strictly increasing/)
    expect(validateExperimentCanarySteps('canary', twoArms, [50, 10])).toMatch(/strictly increasing/)
    expect(validateExperimentCanarySteps('canary', twoArms, [0, 50])).toMatch(/\[1, 100\]/)
    expect(validateExperimentCanarySteps('canary', twoArms, [10, 101])).toMatch(/\[1, 100\]/)
    expect(validateExperimentCanarySteps('canary', twoArms, [10.5, 50])).toMatch(/integer/)
    expect(validateExperimentCanarySteps('split', twoArms, [10, 50])).toMatch(/only allowed/)
  })
})

describe('guardrails validation', () => {
  it('recognizes boolean and numeric attempt/Step Signals with known direction', () => {
    expect(experimentGuardrailSignalKind('served')).toBe('boolean')
    expect(experimentGuardrailSignalKind('latency.ms')).toBe('numeric')
    expect(experimentGuardrailSignalKind('attempts.to_serve')).toBe('numeric')
    expect(experimentGuardrailSignalKind('holds.hit')).toBe('numeric')
    expect(experimentGuardrailSignalKind('tokens.input')).toBe('numeric')
    expect(experimentGuardrailSignalKind('tokens.output')).toBe('numeric')
    expect(experimentGuardrailSignalKind('tokens.cache')).toBe('numeric')
    expect(experimentGuardrailSignalKind('failed.reason')).toBeUndefined()
    expect(experimentGuardrailSignalKind('price.usd')).toBe('numeric')
    expect(experimentGuardrailSignalKind('finding.fate')).toBeUndefined()
    expect(experimentGuardrailSignalKind('finding.raised')).toBeUndefined()
  })

  it('validates margins per signal kind and refuses missing, enum, and duplicate guardrails', () => {
    expect(validateExperimentGuardrail({ signal: 'served', margin: 0 })).toBeUndefined()
    expect(validateExperimentGuardrail({ signal: 'served', margin: 0.99 })).toBeUndefined()
    expect(validateExperimentGuardrail({ signal: 'served', margin: 1 })).toMatch(/\[0, 1\)/)
    expect(validateExperimentGuardrail({ signal: 'served', margin: -0.1 })).toMatch(/\[0, 1\)/)

    expect(validateExperimentGuardrail({ signal: 'latency.ms', margin: 0 })).toBeUndefined()
    expect(validateExperimentGuardrail({ signal: 'latency.ms', margin: 0.49 })).toBeUndefined()
    expect(validateExperimentGuardrail({ signal: 'latency.ms', margin: 0.5 })).toMatch(/\[0, 0\.5\)/)
    expect(validateExperimentGuardrail({ signal: 'attempts.to_serve', margin: -0.01 })).toMatch(/\[0, 0\.5\)/)

    expect(validateExperimentGuardrail({ signal: 'served' })).toMatch(/requires a finite numeric margin/)
    expect(validateExperimentGuardrail({ signal: 'failed.reason', margin: 0.1 })).toMatch(/use "served"/)
    expect(validateExperimentGuardrail({ signal: 'price.usd', margin: 0.1 })).toBeUndefined()
    expect(validateExperimentGuardrail({ signal: 'price.usd', margin: 0.5 })).toMatch(/\[0, 0\.5\)/)
    expect(validateExperimentGuardrail({ signal: 'finding.fate', margin: 0.1 })).toMatch(/enum Signal/)
    expect(validateExperimentGuardrail({ signal: 'finding.raised', margin: 0.1 })).toMatch(/known direction/)

    expect(validateExperimentGuardrails('split', twoArms, undefined)).toMatch(/guardrails is required/)
    expect(validateExperimentGuardrails('split', twoArms, [])).toMatch(/at least one/)
    expect(
      validateExperimentGuardrails('split', twoArms, [
        { signal: 'served', margin: 0.05 },
        { signal: 'served', margin: 0.1 }
      ])
    ).toMatch(/Duplicate/)
  })

  it('enforces shares/steps/guardrails in ExperimentCreate and ExperimentUpdate schemas', () => {
    const decodeCreate = Schema.decodeUnknownSync(ExperimentCreate)
    const decodeUpdate = Schema.decodeUnknownSync(ExperimentUpdate)
    const decodeAdvance = Schema.decodeUnknownSync(ExperimentAdvanceInput)

    const validSplit = decodeCreate({
      name: 'Split 80/20',
      match: { agent: 'builder' },
      arms: twoArms,
      baseline: 'baseline',
      design: 'split',
      shares: { baseline: 80, challenger: 20 },
      guardrails: [{ signal: 'served', margin: 0.1 }],
      unit: 'task',
      measure: { signals: ['latency.ms'] }
    })

    expect(validSplit.shares).toEqual({ baseline: 80, challenger: 20 })
    expect(experimentCurrentShares(validSplit)).toEqual({ baseline: 80, challenger: 20 })

    expect(() =>
      decodeCreate({
        name: 'Bad split sum',
        match: { agent: 'builder' },
        arms: twoArms,
        baseline: 'baseline',
        design: 'split',
        shares: { baseline: 70, challenger: 20 },
        guardrails: [{ signal: 'served', margin: 0.1 }],
        unit: 'task',
        measure: { signals: ['latency.ms'] }
      })
    ).toThrow(/valid shares\/steps and guardrails/)

    expect(() =>
      decodeCreate({
        name: 'Bad canary 3 arms',
        match: { agent: 'builder' },
        arms: threeArms,
        baseline: 'baseline',
        design: 'canary',
        steps: [10, 50],
        guardrails: [{ signal: 'served', margin: 0.1 }],
        unit: 'task',
        measure: { signals: ['latency.ms'] }
      })
    ).toThrow(/valid shares\/steps and guardrails/)

    expect(() =>
      decodeUpdate({
        guardrails: [{ signal: 'failed.reason', margin: 0.1 }]
      })
    ).toThrow(/valid guardrails/)

    expect(decodeAdvance({ personsWords: 'advance to the next step' })).toEqual({
      personsWords: 'advance to the next step'
    })

    expect(
      validateExperimentTrafficConfig({
        design: 'canary',
        arms: twoArms,
        steps: [10, 40, 100],
        guardrails: [{ signal: 'served', margin: 0.15 }]
      })
    ).toBeUndefined()
  })
})

describe('experimentCurrentShares and guardrail veto thresholds', () => {
  it('computes canary shares from currentStepIndex including 100% step', () => {
    const exp = {
      design: 'canary' as const,
      arms: [{ name: 'baseline' }, { name: 'challenger' }],
      baseline: 'baseline',
      steps: [10, 50, 100]
    }

    expect(experimentCurrentShares({ ...exp, currentStepIndex: 0 })).toEqual({ baseline: 90, challenger: 10 })
    expect(experimentCurrentShares({ ...exp, currentStepIndex: 1 })).toEqual({ baseline: 50, challenger: 50 })
    expect(experimentCurrentShares({ ...exp, currentStepIndex: 2 })).toEqual({ baseline: 0, challenger: 100 })
  })

  it('evaluates guardrail veto thresholds strictly against margin', () => {
    expect(experimentGuardrailErrorRate(0.05, 2)).toBeCloseTo(0.025, 10)
    expect(guardrailVetoThreshold('difference', 0.1)).toBeCloseTo(-0.1, 10)
    expect(guardrailVetoThreshold('sign', 0.1)).toBeCloseTo(0.4, 10)

    expect(
      isGuardrailVetoed({ kind: 'difference', margin: 0.1, interval: { low: -0.5, high: -0.11 }, nPairs: 10 })
    ).toBe(true)
    expect(
      isGuardrailVetoed({ kind: 'difference', margin: 0.1, interval: { low: -0.5, high: -0.1 }, nPairs: 10 })
    ).toBe(false)
    expect(isGuardrailVetoed({ kind: 'sign', margin: 0.1, interval: { low: 0.1, high: 0.39 }, nPairs: 10 })).toBe(true)
    expect(isGuardrailVetoed({ kind: 'sign', margin: 0.1, interval: { low: 0.1, high: 0.4 }, nPairs: 10 })).toBe(false)
    expect(isGuardrailVetoed({ kind: 'difference', margin: 0.1, interval: { low: -1, high: -0.5 }, nPairs: 0 })).toBe(
      false
    )
  })

  it('explains vetoed and stepIndex fields on ChoiceRecordArm and renders experiment_vetoed notifications', () => {
    const explanation = explainChoiceRecord({
      record: {
        version: 1,
        agent: { id: 'builder', kit: 'se', kitVersion: '1.0.0', extendsChain: ['builder'] },
        candidates: [{ harness: 'claude', model: 'claude-sonnet-4-5', source: { kind: 'run_override' } }],
        arm: {
          experimentId: 'exp-1',
          arm: 'baseline',
          design: 'canary',
          role: 'live_arm',
          stepIndex: 1,
          vetoed: true,
          assignedArm: 'challenger'
        }
      }
    })

    const items = explanation.sections.find(section => section.kind === 'experiment')?.items ?? []

    expect(items).toContainEqual({ label: 'Step index', detail: '1' })
    expect(items).toContainEqual({ label: 'Vetoed', detail: 'redirected from challenger to baseline' })

    const postVetoBaseline = explainChoiceRecord({
      record: {
        version: 1,
        agent: { id: 'builder', kit: 'se', kitVersion: '1.0.0', extendsChain: ['builder'] },
        candidates: [{ harness: 'claude', model: 'claude-sonnet-4-5', source: { kind: 'run_override' } }],
        arm: {
          experimentId: 'exp-1',
          arm: 'baseline',
          design: 'canary',
          role: 'live_arm',
          stepIndex: 1,
          vetoed: true
        }
      }
    })

    const baselineItems = postVetoBaseline.sections.find(section => section.kind === 'experiment')?.items ?? []

    expect(baselineItems).toContainEqual({
      label: 'Vetoed',
      detail: 'post-veto baseline run (excluded from analysis)'
    })

    const notice = renderNotification({
      kind: 'experiment_vetoed',
      subject: { kind: 'experiment', id: 'exp-1' },
      payload: { cause: 'Canary rollout', reason: 'Guardrail served vetoed challenger' }
    })

    expect(notice.title).toBe('Experiment vetoed: Canary rollout')
    expect(notice.body).toBe('Guardrail served vetoed challenger')
    expect(notice.link).toBe('/loops/-/agents/experiments/exp-1')
  })

  it('refuses measure.quality on split and canary Experiments', () => {
    expect(validateExperimentMeasureForDesign('split', { signals: [], quality: 'finding_fates' })).toMatch(
      /finding_fates/
    )
    expect(validateExperimentMeasureForDesign('canary', { signals: [], quality: 'finding_fates' })).toMatch(
      /finding_fates/
    )
    expect(validateExperimentMeasureForDesign('paired', { signals: [], quality: 'finding_fates' })).toBeUndefined()
    expect(validateExperimentMeasureForDesign('shadow', { signals: [], quality: 'finding_fates' })).toBeUndefined()
    expect(validateExperimentMeasureForDesign('split', { signals: ['latency.ms'] })).toBeUndefined()

    const decodeCreate = Schema.decodeUnknownSync(ExperimentCreate)
    const decodeUpdate = Schema.decodeUnknownSync(ExperimentUpdate)

    expect(() =>
      decodeCreate({
        name: 'Split with quality',
        match: { agent: 'builder' },
        arms: twoArms,
        baseline: 'baseline',
        design: 'split',
        shares: { baseline: 50, challenger: 50 },
        guardrails: [{ signal: 'served', margin: 0.1 }],
        unit: 'run',
        measure: { signals: [], quality: 'finding_fates' }
      })
    ).toThrow(/no measure\.quality/)

    expect(() =>
      decodeUpdate({
        design: 'canary',
        measure: { signals: [], quality: 'finding_fates' }
      })
    ).toThrow(/no measure\.quality/)
  })
})
