import { describe, expect, it } from 'vitest'
import {
  allExperimentMeasuresDecided,
  bettingConfidenceSequence,
  bettingConfidenceSequenceLooks,
  classifierAgreementNetScore,
  clusterQualityContrast,
  clusterSignStatistic,
  computeAAFloor,
  decideMeasureVerdict,
  experimentMeasureSpecOf,
  formatExperimentProposalBody,
  formatExperimentVerdictLines
} from './experiment-verdict'
import { ProposalSafeString } from './proposal'
import { guard } from './schema'
import { canonicalExperimentArmSetKey, canonicalExperimentMatchKey, isAAExperiment } from './experiment'

// Deterministic Mulberry32 PRNG so Monte Carlo tests are 100% reproducible.
const createPrng = (seed: number) => {
  let state = seed >>> 0

  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state

    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// 99% two-sided binomial Monte Carlo margin: z_{0.995} * sqrt(p * (1 - p) / n)
const binomialMargin99 = (p: number, n: number) => 2.5758293035489004 * Math.sqrt((p * (1 - p)) / n)

describe('experiment-verdict pure sequential math (KIT-841)', () => {
  describe('AC1: betting confidence sequence on fixed fixtures at 0.05 and 0.10', () => {
    const signFixture: readonly number[] = [
      1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1
    ]

    it('returns shrinking valid intervals and expected interim decisions at alpha = 0.05 and 0.10', () => {
      const looks05 = bettingConfidenceSequenceLooks(signFixture, { alpha: 0.05, domain: 'unit' })
      const looks10 = bettingConfidenceSequenceLooks(signFixture, { alpha: 0.1, domain: 'unit' })

      expect(looks05).toHaveLength(signFixture.length)
      expect(looks10).toHaveLength(signFixture.length)

      // Intervals shrink monotonically (running intersection) and remain within [0, 1].
      for (let i = 1; i < looks05.length; i++) {
        const prev = looks05[i - 1]
        const cur = looks05[i]

        if (prev === undefined || cur === undefined) throw new Error('expected look interval')
        expect(cur.low).toBeGreaterThanOrEqual(prev.low - 1e-12)
        expect(cur.high).toBeLessThanOrEqual(prev.high + 1e-12)
        expect(cur.low).toBeGreaterThanOrEqual(0)
        expect(cur.high).toBeLessThanOrEqual(1)
      }

      // Alpha = 0.10 decides strictly earlier than (or no later than) alpha = 0.05.
      const firstBetter05 = looks05.findIndex(
        look => decideMeasureVerdict({ kind: 'sign', interval: look }) === 'better'
      )

      const firstBetter10 = looks10.findIndex(
        look => decideMeasureVerdict({ kind: 'sign', interval: look }) === 'better'
      )

      expect(firstBetter10).toBeGreaterThanOrEqual(0)
      expect(firstBetter05).toBeGreaterThanOrEqual(0)
      expect(firstBetter10).toBeLessThanOrEqual(firstBetter05)

      // Before crossing, decision is no_difference_shown_yet; after crossing, every look is better.
      for (let i = 0; i < firstBetter05; i++) {
        const look = looks05[i]

        if (look === undefined) throw new Error('expected look interval')
        expect(decideMeasureVerdict({ kind: 'sign', interval: look })).toBe('no_difference_shown_yet')
      }

      for (let i = firstBetter05; i < looks05.length; i++) {
        const look = looks05[i]

        if (look === undefined) throw new Error('expected look interval')
        expect(decideMeasureVerdict({ kind: 'sign', interval: look })).toBe('better')
      }

      // Exact final interval matches single-shot bettingConfidenceSequence within bisection tolerance.
      const final05 = bettingConfidenceSequence(signFixture, { alpha: 0.05, domain: 'unit' })
      const final10 = bettingConfidenceSequence(signFixture, { alpha: 0.1, domain: 'unit' })
      const last05 = looks05.at(-1)
      const last10 = looks10.at(-1)
      const l05_0 = looks05[0]
      const l05_9 = looks05[9]
      const l05_14 = looks05[14]
      const l05_29 = looks05[29]
      const l10_0 = looks10[0]
      const l10_9 = looks10[9]
      const l10_14 = looks10[14]
      const l10_29 = looks10[29]

      if (!last05 || !last10 || !l05_0 || !l05_9 || !l05_14 || !l05_29 || !l10_0 || !l10_9 || !l10_14 || !l10_29) {
        throw new Error('expected pinned look intervals')
      }

      expect(final05.low).toBeCloseTo(last05.low, 4)
      expect(final05.high).toBeCloseTo(last05.high, 4)
      expect(final10.low).toBeCloseTo(last10.low, 4)
      expect(final10.high).toBeCloseTo(last10.high, 4)

      // Verify concrete pinned interim values (n=1, n=10, n=15, n=30).
      expect(l05_0.low).toBe(0)
      expect(l05_0.high).toBe(1)
      expect(l10_0.low).toBe(0)
      expect(l10_0.high).toBe(1)
      expect(final10.low).toBeGreaterThan(final05.low)
      expect(final05.low).toBeGreaterThan(0.5)
      expect(final05.high).toBe(1)

      // Snapshot the exact interim look numbers for regression stability.
      expect({
        alpha05: {
          firstBetterCluster: firstBetter05 + 1,
          at10: { low: Number(l05_9.low.toFixed(4)), high: Number(l05_9.high.toFixed(4)) },
          at15: { low: Number(l05_14.low.toFixed(4)), high: Number(l05_14.high.toFixed(4)) },
          at30: { low: Number(l05_29.low.toFixed(4)), high: Number(l05_29.high.toFixed(4)) }
        },
        alpha10: {
          firstBetterCluster: firstBetter10 + 1,
          at10: { low: Number(l10_9.low.toFixed(4)), high: Number(l10_9.high.toFixed(4)) },
          at15: { low: Number(l10_14.low.toFixed(4)), high: Number(l10_14.high.toFixed(4)) },
          at30: { low: Number(l10_29.low.toFixed(4)), high: Number(l10_29.high.toFixed(4)) }
        }
      }).toEqual({
        alpha05: {
          firstBetterCluster: 17,
          at10: { low: 0.1078, high: 1 },
          at15: { low: 0.4424, high: 1 },
          at30: { low: 0.7383, high: 1 }
        },
        alpha10: {
          firstBetterCluster: 14,
          at10: { low: 0.3015, high: 1 },
          at15: { low: 0.5579, high: 1 },
          at30: { low: 0.79, high: 1 }
        }
      })
    })

    it('handles signed [-1, 1] quality and served contrasts with worse and not_worse decisions', () => {
      const worseQ = Array.from({ length: 30 }, () => -0.8)
      const ci05 = bettingConfidenceSequence(worseQ, { alpha: 0.05, domain: 'signed' })
      const ci10 = bettingConfidenceSequence(worseQ, { alpha: 0.1, domain: 'signed' })

      expect(ci05.low).toBeGreaterThanOrEqual(-1)
      expect(ci05.high).toBeLessThan(0)
      expect(ci10.high).toBeLessThan(ci05.high)
      expect(decideMeasureVerdict({ kind: 'quality', interval: ci05, floor: 0.5 })).toBe('worse')
      expect(decideMeasureVerdict({ kind: 'difference', interval: ci05 })).toBe('worse')

      // Ambiguous interval covering 0 whose lower bound is >= -floor yields not_worse (quality only).
      expect(decideMeasureVerdict({ kind: 'quality', interval: { low: -0.15, high: 0.1 }, floor: 0.2 })).toBe(
        'not_worse'
      )
      expect(decideMeasureVerdict({ kind: 'quality', interval: { low: -0.25, high: 0.1 }, floor: 0.2 })).toBe(
        'no_difference_shown_yet'
      )
      expect(decideMeasureVerdict({ kind: 'difference', interval: { low: -0.15, high: 0.1 }, floor: 0.2 })).toBe(
        'no_difference_shown_yet'
      )

      // Never return not_worse when nClusters === 0 or floor is >= 1, negative, or non-finite.
      expect(decideMeasureVerdict({ kind: 'quality', interval: { low: -1, high: 1 }, floor: 1, nClusters: 0 })).toBe(
        'no_difference_shown_yet'
      )
      expect(
        decideMeasureVerdict({ kind: 'quality', interval: { low: -0.15, high: 0.1 }, floor: 0.2, nClusters: 0 })
      ).toBe('no_difference_shown_yet')
      expect(decideMeasureVerdict({ kind: 'quality', interval: { low: -1, high: 1 }, floor: 1, nClusters: 20 })).toBe(
        'no_difference_shown_yet'
      )
      expect(
        decideMeasureVerdict({ kind: 'quality', interval: { low: -0.15, high: 0.1 }, floor: 1.5, nClusters: 20 })
      ).toBe('no_difference_shown_yet')
      expect(
        decideMeasureVerdict({ kind: 'quality', interval: { low: -0.15, high: 0.1 }, floor: -0.1, nClusters: 20 })
      ).toBe('no_difference_shown_yet')
      expect(
        decideMeasureVerdict({ kind: 'quality', interval: { low: -0.15, high: 0.1 }, floor: Number.NaN, nClusters: 20 })
      ).toBe('no_difference_shown_yet')

      // Empty observations return full uninformative interval.
      expect(bettingConfidenceSequence([], { alpha: 0.05, domain: 'unit' })).toEqual({ low: 0, high: 1, n: 0 })
      expect(bettingConfidenceSequence([], { alpha: 0.05, domain: 'signed' })).toEqual({ low: -1, high: 1, n: 0 })
    })

    it('rejects invalid alpha and out-of-domain observations', () => {
      expect(() => bettingConfidenceSequence([0.5], { alpha: 0 })).toThrow(RangeError)
      expect(() => bettingConfidenceSequence([0.5], { alpha: 1 })).toThrow(RangeError)
      expect(() => bettingConfidenceSequence([1.2], { alpha: 0.05, domain: 'unit' })).toThrow(RangeError)
      expect(() => bettingConfidenceSequence([-0.1], { alpha: 0.05, domain: 'unit' })).toThrow(RangeError)
      expect(() => bettingConfidenceSequence([-1.1], { alpha: 0.05, domain: 'signed' })).toThrow(RangeError)
      expect(() => bettingConfidenceSequence([Number.NaN], { alpha: 0.05, domain: 'unit' })).toThrow(RangeError)
    })
  })

  describe('AC2: 2,000-run Monte Carlo sequential error control and power', () => {
    const runs = 2_000
    const horizon = 120

    for (const alpha of [0.05, 0.1] as const) {
      it(`controls false positive rate across every look at alpha = ${alpha} (n=${runs})`, () => {
        const rand = createPrng(alpha === 0.05 ? 20270841 : 20270842)
        let falsePositives = 0

        for (let r = 0; r < runs; r++) {
          const xs: number[] = []

          for (let t = 0; t < horizon; t++) {
            // Balanced A/A sign statistic: P(s=1) = 0.5, P(s=0) = 0.5 -> E[s] = 0.5.
            xs.push(rand() < 0.5 ? 1 : 0)
          }

          const looks = bettingConfidenceSequenceLooks(xs, { alpha, domain: 'unit' })

          if (
            looks.some(look => decideMeasureVerdict({ kind: 'sign', interval: look }) !== 'no_difference_shown_yet')
          ) {
            falsePositives++
          }
        }

        const fpr = falsePositives / runs
        const limit = alpha + binomialMargin99(alpha, runs)

        expect(fpr).toBeLessThanOrEqual(limit)
      }, 30_000)
    }

    it('detects a simulated true difference reliably', () => {
      const rand = createPrng(20270843)
      const xs: number[] = []

      // True probability 0.78 (clear challenger win over 0.5 null).
      for (let t = 0; t < 120; t++) {
        xs.push(rand() < 0.78 ? 1 : 0)
      }

      const result = bettingConfidenceSequence(xs, { alpha: 0.05, domain: 'unit' })

      expect(decideMeasureVerdict({ kind: 'sign', interval: result })).toBe('better')
      expect(result.low).toBeGreaterThan(0.5)
    })
  })

  describe('A/A floor monotonicity and helpers', () => {
    it('gives a higher or equal A/A floor at errorRate 0.01 than at 0.05 on the same clusters', () => {
      const samples = [
        [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        [0, 0.25, 0, 0, 0.1, 0, 0, 0.2, 0, 0, 0, 0.15, 0, 0, 0, 0.2, 0, 0, 0, 0],
        [0.1, 0.2, 0.3, 0.0, 0.1, 0.25, 0.15, 0.05, 0.2, 0.1, 0.0, 0.3, 0.15, 0.1, 0.2]
      ]

      for (const absQ of samples) {
        const floor01 = computeAAFloor(absQ, 0.01)
        const floor05 = computeAAFloor(absQ, 0.05)

        expect(floor01).toBeGreaterThanOrEqual(floor05)
        expect(floor01).toBeGreaterThanOrEqual(0)
        expect(floor01).toBeLessThanOrEqual(1)
      }
    })

    it('computes sign and quality cluster statistics and identifies A/A experiments', () => {
      expect(clusterSignStatistic(100, 80)).toBe(1)
      expect(clusterSignStatistic(100, 100)).toBe(0.5)
      expect(clusterSignStatistic(100, 120)).toBe(0)

      expect(clusterQualityContrast(2, 4, 5)).toBeCloseTo(0.4, 8)
      expect(clusterQualityContrast(4, 2, 5)).toBeCloseTo(-0.4, 8)
      expect(clusterQualityContrast(0, 0, 0)).toBeNull()

      expect(experimentMeasureSpecOf('finding_fates')?.kind).toBe('quality')
      expect(experimentMeasureSpecOf('served')).toEqual({
        kind: 'difference',
        direction: 'higher_is_better',
        intentionToTreat: true
      })
      expect(experimentMeasureSpecOf('tokens.input')).toEqual({
        kind: 'sign',
        direction: 'lower_is_better',
        intentionToTreat: false
      })
      expect(experimentMeasureSpecOf('attempts.to_serve')?.intentionToTreat).toBe(true)
      expect(experimentMeasureSpecOf('price.usd')).toEqual({
        kind: 'sign',
        direction: 'lower_is_better',
        intentionToTreat: false
      })

      expect(
        isAAExperiment([
          { name: 'a', set: { effort: 'medium', candidates: ['prof-1'] } },
          { name: 'b', set: { candidates: ['prof-1'], effort: 'medium' } }
        ])
      ).toBe(true)
      expect(
        isAAExperiment([
          { name: 'a', set: { effort: 'medium' } },
          { name: 'b', set: { effort: 'high' } }
        ])
      ).toBe(false)

      expect(canonicalExperimentMatchKey({ agent: ['b', 'a'], role: 'review' })).toBe(
        canonicalExperimentMatchKey({ role: 'review', agent: ['a', 'b'] })
      )
      expect(canonicalExperimentArmSetKey({ effort: 'low', skills: { add: ['x'] } })).toBe(
        canonicalExperimentArmSetKey({ skills: { add: ['x'] }, effort: 'low' })
      )
    })

    it('formats verdict lines without ever calling tokens cost', () => {
      const lines = formatExperimentVerdictLines({
        errorRate: 0.05,
        perInterval: 0.025,
        isAA: false,
        concludedReason: 'all_decided',
        aaFloor: { experimentId: 'aa-1', floor: 0.1234, errorRate: 0.05, nClusters: 12 },
        measures: [
          {
            challenger: 'chal',
            baseline: 'base',
            measure: 'tokens.input',
            kind: 'sign',
            direction: 'lower_is_better',
            verdict: 'better',
            interval: { low: 0.52, high: 0.91 },
            nClusters: 18,
            excluded: { incomplete: 1, armUnavailable: 2, skipped: 0, missingData: 0, total: 3 }
          },
          {
            challenger: 'chal',
            baseline: 'base',
            measure: 'finding_fates',
            kind: 'quality',
            direction: 'higher_is_better',
            verdict: 'not_worse',
            interval: { low: -0.09, high: 0.12 },
            nClusters: 18,
            excluded: { incomplete: 0, armUnavailable: 2, skipped: 0, missingData: 1, total: 3 },
            floor: { experimentId: 'aa-1', floor: 0.1234, errorRate: 0.05, nClusters: 12 }
          }
        ]
      })

      const joined = lines.join('\n')

      expect(joined).toContain('tokens.input')
      expect(joined).toContain('verdict=better')
      expect(joined).toContain('verdict=not_worse')
      expect(joined).toContain('floor=0.1234')
      expect(joined).toContain('aaErrorRate=0.05')
      expect(joined.toLowerCase()).not.toContain('cost')

      expect(
        allExperimentMeasuresDecided([
          {
            challenger: 'chal',
            baseline: 'base',
            measure: 'tokens.input',
            kind: 'sign',
            direction: 'lower_is_better',
            verdict: 'better',
            interval: { low: 0.52, high: 0.91 },
            nClusters: 18,
            excluded: { incomplete: 0, armUnavailable: 0, skipped: 0, missingData: 0, total: 0 }
          }
        ])
      ).toBe(true)
    })

    it('collapses newlines and control whitespace in formatExperimentProposalBody', () => {
      const body = formatExperimentProposalBody({
        experimentId: 'exp-1',
        experimentName: 'Line one\nLine two\r\n  Line\tthree',
        arm: 'astra\nnext',
        baseline: 'sol\rbase',
        qualifies: false,
        qualificationReasons: ['quality\ncheck failed'],
        verdicts: {
          errorRate: 0.05,
          perInterval: 0.025,
          isAA: false,
          measures: [
            {
              challenger: 'astra\nnext',
              baseline: 'sol\rbase',
              measure: 'tokens.input',
              kind: 'sign',
              direction: 'lower_is_better',
              verdict: 'better',
              interval: { low: 0.55, high: 0.9 },
              nClusters: 12,
              excluded: { incomplete: 0, armUnavailable: 0, skipped: 0, missingData: 0, total: 0 }
            }
          ]
        }
      })

      expect(body).not.toMatch(/[\r\n]/u)
      expect(body).toContain('Experiment "Line one Line two Line three" (exp-1)')
      expect(body).toContain('arm "astra next" vs baseline "sol base"')
      expect(body).toContain('quality check failed')
      expect(guard(ProposalSafeString)(body)).toBe(true)
    })
  })

  describe('classifierAgreementNetScore (KIT-843)', () => {
    it('computes net in [-1, 1] for all combinations of static and model agreement', () => {
      expect(classifierAgreementNetScore({ staticAgreement: null, modelAgreement: null })).toBeNull()
      expect(classifierAgreementNetScore({ staticAgreement: null, modelAgreement: true })).toBe(1)
      expect(classifierAgreementNetScore({ staticAgreement: null, modelAgreement: false })).toBe(-1)
      expect(classifierAgreementNetScore({ staticAgreement: true, modelAgreement: null })).toBe(0)
      expect(classifierAgreementNetScore({ staticAgreement: true, modelAgreement: true })).toBe(0)
      expect(classifierAgreementNetScore({ staticAgreement: true, modelAgreement: false })).toBe(-1)
      expect(classifierAgreementNetScore({ staticAgreement: false, modelAgreement: null })).toBe(0)
      expect(classifierAgreementNetScore({ staticAgreement: false, modelAgreement: true })).toBe(0)
      expect(classifierAgreementNetScore({ staticAgreement: false, modelAgreement: false })).toBe(0)
    })

    it('treats classifier.agreement as a higher-is-better difference measure', () => {
      expect(experimentMeasureSpecOf('classifier.agreement')).toEqual({
        kind: 'difference',
        direction: 'higher_is_better',
        intentionToTreat: true
      })
    })
  })
})
