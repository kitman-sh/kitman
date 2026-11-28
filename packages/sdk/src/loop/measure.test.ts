import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { defineLoop, judgeMeasurement, measure, Measurement, noiseFloor, testLoop, type MeasurePlan } from './index'

const plan: MeasurePlan = {
  command: 'bun bench.ts',
  metrics: [
    { name: 'wall_ms', direction: 'lower', role: 'primary' },
    { name: 'rss_mb', direction: 'lower', role: 'guardrail' },
    { name: 'instructions', direction: 'lower', role: 'guardrail', lowVariance: true }
  ]
}

const samples = (wall: readonly number[], rss = 50, instructions = 1_000) =>
  wall.map(wall_ms => ({ wall_ms, rss_mb: rss, instructions }))

const limits = { threshold: 0.05, tolerance: 0.02 }

describe('judgeMeasurement', () => {
  it('reports per-metric stats and a gain when the primary improves past threshold and noise', () => {
    const judged = judgeMeasurement(
      plan,
      { base: samples([100, 102, 98, 100, 100]), head: samples([80, 81, 79, 80, 80]) },
      { wall_ms: 0.01 },
      limits
    )

    expect(judged.verdict).toBe('gain')
    expect(judged.metrics[0]).toMatchObject({
      name: 'wall_ms',
      base: { samples: 5, median: 100, min: 98, max: 102 },
      head: { samples: 5, median: 80 },
      change: 0.2,
      noise: 0.01
    })
  })

  it('counts the noise floor against the gain', () => {
    const measured = { base: samples([100, 100, 100]), head: samples([92, 92, 92]) }

    expect(judgeMeasurement(plan, measured, { wall_ms: 0 }, limits).verdict).toBe('gain')
    expect(judgeMeasurement(plan, measured, { wall_ms: 0.04 }, limits).verdict).toBe('no_gain')
  })

  it('finds a guardrail regression beyond tolerance even when the primary gained', () => {
    const judged = judgeMeasurement(
      plan,
      { base: samples([100, 100, 100], 50), head: samples([70, 70, 70], 60) },
      {},
      limits
    )

    expect(judged.verdict).toBe('guardrail_regressed')
    expect(judged.reason).toContain('rss_mb got 20.0% worse')
    expect(judgeMeasurement(plan, { base: samples([100], 50), head: samples([70], 50.5) }, {}, limits).verdict).toBe(
      'gain'
    )
  })

  it('counts a guardrail rising from zero as a regression, not as no change', () => {
    const errors: MeasurePlan = {
      command: 'bun bench.ts',
      metrics: [
        { name: 'wall_ms', direction: 'lower', role: 'primary' },
        { name: 'errors', direction: 'lower', role: 'guardrail' }
      ]
    }

    const judged = judgeMeasurement(
      errors,
      { base: [{ wall_ms: 100, errors: 0 }], head: [{ wall_ms: 50, errors: 10 }] },
      {},
      limits
    )

    expect(judged.verdict).toBe('guardrail_regressed')
    expect(judged.reason).toContain('errors got 100.0% worse')
  })

  it('judges nothing when any declared metric has no samples on either side', () => {
    const withoutRss = samples([70, 70, 70]).map(({ wall_ms, instructions }) => ({ wall_ms, instructions }))

    const judged = judgeMeasurement(plan, { base: samples([100, 100, 100]), head: withoutRss }, {}, limits)

    expect(judged.verdict).toBe('too_noisy')
    expect(judged.reason).toBe('rss_mb is missing from some samples')
  })

  it('judges nothing when a metric is missing from some samples, rather than judging the few that have it', () => {
    const [kept, ...rest] = samples([1, 1, 1, 1, 1])
    const mostlyMissing = [kept ?? {}, ...rest.map(({ rss_mb, instructions }) => ({ rss_mb, instructions }))]

    const judged = judgeMeasurement(plan, { base: samples([100, 100, 100, 100, 100]), head: mostlyMissing }, {}, limits)

    expect(judged.verdict).toBe('too_noisy')
    expect(judged.reason).toBe('wall_ms is missing from some samples')

    const baseAgain = samples([100, 100]).map(({ wall_ms, rss_mb }) => ({ wall_ms, rss_mb }))
    const measured = { base: samples([100, 100]), head: samples([80, 80]), baseAgain }

    expect(judgeMeasurement(plan, measured, noiseFloor(plan, measured), limits)).toMatchObject({
      verdict: 'too_noisy',
      reason: 'instructions is missing from some samples'
    })
  })

  it('calls a primary that strays from itself too noisy, and names the steadier metric to judge on', () => {
    const noise = noiseFloor(plan, {
      base: samples([100, 130, 80, 120]),
      head: samples([90, 90, 90, 90]),
      baseAgain: samples([140, 90, 110, 100])
    })

    const judged = judgeMeasurement(plan, { base: samples([100]), head: samples([50]) }, noise, limits)

    expect(noise.instructions).toBe(0)
    expect(judged.verdict).toBe('too_noisy')
    expect(judged.suggestion).toBe('Make instructions, which varies less, the primary metric')
  })
})

describe('measure', () => {
  const tune = defineLoop({
    id: 'tune-sample',
    input: Schema.Struct({}),
    output: Schema.Array(Measurement),
    title: 'Sample',
    agents: {},
    checkout: 'read',
    capabilities: ['measure'],
    run: () =>
      Effect.gen(function* () {
        const first = yield* measure('calibrate', { plan, samples: 3 })
        const second = yield* measure('cycle-1', { plan, samples: 3, base: 'cycle-start', head: 'cycle-head' })

        return [first, second]
      })
  })

  it.effect('measures base against itself first, and judges later measurements against that noise floor', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(tune, {
        input: {},
        measurements: {
          calibrate: {
            base: samples([100, 104, 96]),
            head: samples([100, 100, 100]),
            baseAgain: samples([104, 103, 105])
          },
          // An 8% gain: past the 5% threshold alone, but not past it and the 4% noise floor.
          'cycle-1': { base: samples([100, 100, 100]), head: samples([92, 92, 92]) }
        }
      })

      if (!Exit.isSuccess(run.result)) return yield* Effect.die(run.result)
      const [first, second] = run.result.value

      expect(first?.metrics[0]?.noise).toBeCloseTo(0.04)
      expect(second?.metrics[0]?.noise).toBeCloseTo(0.04)
      expect(second?.verdict).toBe('no_gain')
      expect(run.steps.map(step => [step.name, step.kind])).toEqual([
        ['calibrate', 'measure'],
        ['cycle-1', 'measure']
      ])
    })
  )

  it.effect('measures the noise floor again when the first measurement of it was missing samples', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(tune, {
        input: {},
        measurements: {
          calibrate: {
            base: samples([100, 100, 100]),
            head: samples([100, 100, 100]),
            baseAgain: samples([100, 100, 100]).map(({ rss_mb, instructions }) => ({ rss_mb, instructions }))
          },
          'cycle-1': {
            base: samples([100, 104, 96]),
            head: samples([80, 80, 80]),
            baseAgain: samples([104, 103, 105])
          }
        }
      })

      if (!Exit.isSuccess(run.result)) return yield* Effect.die(run.result)
      const [first, second] = run.result.value

      expect(first?.verdict).toBe('too_noisy')
      expect(second?.metrics[0]?.noise).toBeCloseTo(0.04)
      expect(second?.verdict).toBe('gain')
    })
  )
})
