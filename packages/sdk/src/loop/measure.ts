import type { ResourceClass } from '@kitman/core/resource-class'
import { MeasureEvidence, MeasurePlan } from '@kitman/core/work-unit'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { DurableDeferred } from 'effect/workflow'
import { launch, LoopRun, resourceClassSent, StepFailed, takeStep } from './steps'

export { MeasurePlan }

export const MetricStats = Schema.Struct({
  samples: Schema.Finite,
  median: Schema.Finite,
  mean: Schema.Finite,
  min: Schema.Finite,
  max: Schema.Finite,
  stdev: Schema.Finite
})

export type MetricStats = typeof MetricStats.Type

export const MeasureVerdict = Schema.Literals(['gain', 'no_gain', 'guardrail_regressed', 'too_noisy'])

export type MeasureVerdict = typeof MeasureVerdict.Type

/**
 * What the host measured, and its verdict. `change` is the head's improvement over the base as a fraction of the
 * base's median, positive when better in the metric's direction; `noise` is the base measured against itself.
 */
export const Measurement = Schema.Struct({
  verdict: MeasureVerdict,
  /** Why the verdict, in a line a ChangeRequest body can carry. */
  reason: Schema.String,
  metrics: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      role: Schema.Literals(['primary', 'guardrail']),
      direction: Schema.Literals(['lower', 'higher']),
      base: MetricStats,
      head: MetricStats,
      change: Schema.Finite,
      noise: Schema.Finite
    })
  ),
  /** On `too_noisy`, what to judge on instead. */
  suggestion: Schema.optional(Schema.String),
  evidence: MeasureEvidence
})

export type Measurement = typeof Measurement.Type

/** The noise floor by metric, from the Run's first measurement. */
export type NoiseFloor = { readonly [metric: string]: number }

export const measureDeferred = (step: string) =>
  DurableDeferred.make(`measure/${step}`, { success: MeasureEvidence, error: StepFailed })

const stats = (values: readonly number[]): MetricStats => {
  if (values.length === 0) return { samples: 0, median: 0, mean: 0, min: 0, max: 0, stdev: 0 }
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length

  return {
    samples: values.length,
    median: sorted.length % 2 === 0 ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2 : (sorted[middle] ?? 0),
    mean,
    min: sorted[0] ?? 0,
    max: sorted.at(-1) ?? 0,
    stdev: Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length)
  }
}

const valuesOf = (samples: MeasureEvidence['base'], metric: string) =>
  samples.flatMap(sample => (sample[metric] === undefined ? [] : [sample[metric]]))

/**
 * The plan's metrics some sample left out, or no sample measured: judging what the rest had would compare a few
 * samples against many.
 */
const incomplete = (plan: MeasurePlan, evidence: MeasureEvidence) =>
  plan.metrics
    .map(metric => metric.name)
    .filter(
      metric =>
        evidence.base.length === 0 ||
        evidence.head.length === 0 ||
        [...evidence.base, ...evidence.head, ...(evidence.baseAgain ?? [])].some(sample => sample[metric] === undefined)
    )

/** `delta` as a fraction of `of`; any change from zero counts as all of it (100%), in its own direction. */
const relative = (delta: number, of: number) => (of === 0 ? Math.sign(delta) : delta / Math.abs(of))

/**
 * The noise floor of each metric: how far the base strays from itself, as the larger of its spread and the gap
 * between its two medians.
 */
export const noiseFloor = (plan: MeasurePlan, evidence: MeasureEvidence): NoiseFloor =>
  Object.fromEntries(
    plan.metrics.map(metric => {
      const base = stats(valuesOf(evidence.base, metric.name))
      const again = stats(valuesOf(evidence.baseAgain ?? [], metric.name))
      const spread = relative(base.stdev, base.median)
      const gap = again.samples === 0 ? 0 : relative(Math.abs(again.median - base.median), base.median)

      return [metric.name, Math.max(spread, gap)]
    })
  )

/**
 * Judges a measurement: `too_noisy` when the primary metric's noise floor exceeds `threshold`; else
 * `guardrail_regressed` when a guardrail got worse by more than `tolerance` beyond its noise, whatever the primary
 * did; else `gain` when the primary improved by more than `threshold` beyond its noise; else `no_gain`.
 */
export const judgeMeasurement = (
  plan: MeasurePlan,
  evidence: MeasureEvidence,
  noise: NoiseFloor,
  limits: { readonly threshold: number; readonly tolerance: number }
): Measurement => {
  const metrics = plan.metrics.map(metric => {
    const base = stats(valuesOf(evidence.base, metric.name))
    const head = stats(valuesOf(evidence.head, metric.name))
    const delta = metric.direction === 'lower' ? base.median - head.median : head.median - base.median
    const change = base.samples === 0 || head.samples === 0 ? 0 : relative(delta, base.median)

    return { ...metric, base, head, change, noise: noise[metric.name] ?? 0 }
  })

  const percent = (fraction: number) => `${(fraction * 100).toFixed(1)}%`
  const primary = metrics.find(metric => metric.role === 'primary')
  const judged = { metrics, evidence }

  if (primary === undefined) return { ...judged, verdict: 'too_noisy', reason: 'The plan names no primary metric' }

  const missing = incomplete(plan, evidence)

  if (missing.length > 0)
    return { ...judged, verdict: 'too_noisy', reason: `${missing.join(', ')} is missing from some samples` }

  if (!Number.isFinite(primary.noise) || primary.noise > limits.threshold) {
    const steadier = plan.metrics.find(metric => metric.lowVariance === true && metric.name !== primary.name)

    return {
      ...judged,
      verdict: 'too_noisy',
      reason: `${primary.name} strays ${percent(primary.noise)} from itself, more than the ${percent(limits.threshold)} threshold`,
      suggestion:
        steadier === undefined
          ? 'Measure a low-variance counter (instructions, allocations, queries) and make it the primary metric'
          : `Make ${steadier.name}, which varies less, the primary metric`
    }
  }

  const regressed = metrics.filter(
    metric => metric.role === 'guardrail' && metric.change < -(limits.tolerance + metric.noise)
  )

  if (regressed.length > 0)
    return {
      ...judged,
      verdict: 'guardrail_regressed',
      reason: regressed
        .map(
          metric =>
            `${metric.name} got ${percent(-metric.change)} worse, beyond the ${percent(limits.tolerance)} tolerance`
        )
        .join('; ')
    }

  return primary.change > limits.threshold + primary.noise
    ? {
        ...judged,
        verdict: 'gain',
        reason: `${primary.name} improved ${percent(primary.change)}, past the ${percent(limits.threshold)} threshold and ${percent(primary.noise)} of noise`
      }
    : {
        ...judged,
        verdict: 'no_gain',
        reason: `${primary.name} changed ${percent(primary.change)}, within the ${percent(limits.threshold)} threshold and ${percent(primary.noise)} of noise`
      }
}

/** Each Run's noise floor, from its first measurement; a replay measures in the same order, so it finds the same. */
const floors = new WeakMap<LoopRun['Service'], NoiseFloor>()

/**
 * Benchmarks `head` (the Run's head when left out) against `base` (its base branch's head when left out) on a Runner,
 * with no agent: `samples` of each, interleaved, after the plan's warmup. The Run's first measurement also measures
 * the base against itself, and every verdict allows for that noise floor. `threshold` is the smallest gain that
 * counts and `tolerance` how much worse a guardrail may get, both fractions of the base.
 */
export const measure = (
  name: string,
  request: {
    readonly plan: MeasurePlan
    readonly base?: string
    readonly head?: string
    readonly samples?: number
    readonly threshold?: number
    readonly tolerance?: number
    /** `exclusive` keeps other compute work from skewing the samples; `compute` when left out. */
    readonly resourceClass?: ResourceClass
  }
) =>
  takeStep(name, 'measure', 'measure', name =>
    Effect.gen(function* () {
      const run = yield* LoopRun
      const known = floors.get(run)
      const deferred = measureDeferred(name)
      const inClass = yield* resourceClassSent(request.resourceClass)

      yield* launch(deferred, (host, token) =>
        host.startVerification({
          step: name,
          ...(request.head === undefined ? undefined : { revision: request.head }),
          measure: {
            ...(request.base === undefined ? undefined : { base: request.base }),
            plan: request.plan,
            samples: request.samples ?? 5,
            calibrate: known === undefined
          },
          ...inClass,
          token
        })
      )

      const evidence = yield* DurableDeferred.await(deferred)
      const noise = known ?? noiseFloor(request.plan, evidence)

      if (known === undefined && incomplete(request.plan, evidence).length === 0) floors.set(run, noise)

      return judgeMeasurement(request.plan, evidence, noise, {
        threshold: request.threshold ?? 0.05,
        tolerance: request.tolerance ?? 0.02
      })
    })
  )
