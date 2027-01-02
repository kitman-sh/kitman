import { describe, expect, it } from '@effect/vitest'
import { toDate } from '@kitman/core/time'
import { classifierStepsOf, stepFallback, stepsOf, unstartedJudgesOf } from './run-displays'

const attempt = (
  stepKey: string,
  number: number,
  tokens: { reported: boolean | null; input?: number; output?: number; cached?: number },
  launch: { harness?: string; model?: string } = {}
) => ({
  id: `${stepKey}-${number}`,
  stepKey,
  attempt: number,
  status: 'completed' as const,
  failureSummary: null,
  submittedOutputJson: null,
  revision: null,
  createdAt: toDate('2026-11-17T10:00:00Z'),
  completedAt: null,
  tokensReported: tokens.reported,
  inputTokens: tokens.input ?? null,
  outputTokens: tokens.output ?? null,
  cachedTokens: tokens.cached ?? null,
  harness: launch.harness ?? null,
  model: launch.model ?? null
})

describe('a Run’s Steps', () => {
  it('name the judges whose latest attempt never ran its agent', () => {
    expect(
      unstartedJudgesOf([
        { stepKey: 'review', unstartedJudge: false },
        { stepKey: 'judge:1', unstartedJudge: false },
        { stepKey: 'judge:2', unstartedJudge: true },
        { stepKey: 'judge:3', unstartedJudge: true },
        { stepKey: 'judge:3', unstartedJudge: false },
        { stepKey: 'judge:4', unstartedJudge: false },
        { stepKey: 'judge:4', unstartedJudge: true }
      ])
    ).toEqual(['judge:2', 'judge:4'])
  })

  it('name the background Classifier Steps among a Run’s attempts', () => {
    expect(
      classifierStepsOf([
        { stepKey: 'build', classifierAttempt: false },
        { stepKey: 'classify:risk:r1:abcd', classifierAttempt: true },
        { stepKey: 'classify:risk:r1:abcd', classifierAttempt: true },
        { stepKey: 'review', classifierAttempt: false },
        { stepKey: 'classify:scope:r2:ef01', classifierAttempt: true }
      ])
    ).toEqual(['classify:risk:r1:abcd', 'classify:scope:r2:ef01'])
  })

  it('give each attempt’s tokens and add up each Step’s', () => {
    const steps = stepsOf([
      attempt('build', 1, { reported: true, input: 100, output: 10, cached: 1_000 }),
      attempt('build', 2, { reported: true, input: 50, output: 5, cached: 500 }),
      attempt('review', 1, { reported: false }),
      attempt('verify', 1, { reported: null })
    ])

    expect(steps.map(step => [step.name, step.tokens, step.attempts.map(tried => tried.tokens)])).toEqual([
      [
        'build',
        { input: 150, output: 15, cached: 1_500 },
        [
          { input: 100, output: 10, cached: 1_000 },
          { input: 50, output: 5, cached: 500 }
        ]
      ],
      ['review', undefined, ['none']],
      ['verify', undefined, [undefined]]
    ])
  })
  it('give the Harness and model each attempt launched on, so a fallback keeps its own', () => {
    const tokens = { reported: true, input: 1, output: 1, cached: 1 }

    const [step] = stepsOf([
      attempt('review', 1, tokens, { harness: 'pi', model: 'openai-codex/gpt-6.2-sol' }),
      attempt('review', 2, tokens, { harness: 'claude' }),
      attempt('review', 3, tokens)
    ])

    expect(step?.attempts.map(({ harness, model }) => [harness, model])).toEqual([
      ['pi', 'openai-codex/gpt-6.2-sol'],
      ['claude', undefined],
      [undefined, undefined]
    ])
  })
})

describe('a Step’s fallback', () => {
  const launched = {
    startedAt: toDate('2026-11-17T10:00:00Z'),
    ranAgent: true,
    ranHarness: 'claude',
    ranModel: 'opus',
    ranEffort: null,
    firstPassedOver: { harness: 'pi', reason: 'out_of_quota' as const },
    unplacedClaim: null
  }

  const onFirst = { ranHarness: 'pi', firstPassedOver: null }

  it('is gone once a retry ran on the first choice', () => {
    expect(stepFallback([launched])).toEqual({
      harness: 'claude',
      model: 'opus',
      firstChoice: { harness: 'pi', reason: 'out_of_quota' }
    })
    expect(stepFallback([launched, { ...launched, ...onFirst }])).toBeUndefined()
  })

  it('stays while the next attempt waits for a Runner, or was claimed but its Harness never started', () => {
    expect(stepFallback([launched, { ...launched, ...onFirst, startedAt: null }])).toMatchObject({
      harness: 'claude'
    })
    expect(stepFallback([launched, { ...launched, ...onFirst, ranAgent: false }])).toMatchObject({
      harness: 'claude'
    })
  })

  it('is not where no Harness started', () => {
    expect(stepFallback([{ ...launched, ranAgent: false }])).toBeUndefined()
  })

  describe('claimed before Kitman recorded the choice it took', () => {
    const model = 'gpt-6.2-sol'

    const choices = [
      { model, effort: 'high' as const },
      { harness: 'claude', model },
      { harness: 'pi', model, effort: 'low' as const }
    ]

    const unplaced = (claim: NonNullable<Parameters<typeof stepFallback>[0][number]['unplacedClaim']>) => ({
      ...launched,
      firstPassedOver: null,
      unplacedClaim: claim
    })

    it('names a first choice its claim left out as the Runner’s default it duplicates, with no skipped choice', () => {
      expect(
        stepFallback([unplaced({ choices, cannotServe: [{ harness: 'pi', model, reason: 'out_of_quota' }] })])
      ).toMatchObject({ firstChoice: { harness: 'pi', model, effort: 'high', reason: 'out_of_quota' } })
    })

    it('names the first choice, not the first one it skipped, when that was left out', () => {
      expect(
        stepFallback([
          {
            ...unplaced({
              choices,
              cannotServe: [{ harness: 'pi', model, reason: 'rate_limited' }],
              skipped: [{ harness: 'claude', model, reason: 'not_on_runner' }]
            }),
            ranHarness: 'pi'
          }
        ])
      ).toMatchObject({ harness: 'pi', firstChoice: { harness: 'pi', model, effort: 'high', reason: 'rate_limited' } })
    })

    it('takes the first skipped choice when it was the first one offered', () => {
      expect(
        stepFallback([
          unplaced({ choices: choices.slice(1), skipped: [{ harness: 'claude', model, reason: 'not_on_runner' }] })
        ])
      ).toMatchObject({ firstChoice: { harness: 'claude', reason: 'not_on_runner' } })
    })

    it('marks nothing for a claim of the first choice', () => {
      expect(stepFallback([unplaced({ choices })])).toBeUndefined()
    })
  })
})
