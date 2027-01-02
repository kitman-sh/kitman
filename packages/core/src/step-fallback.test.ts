import { describe, expect, it } from '@effect/vitest'
import { reportedModelName } from './loop'
import { stepFallbackWords, skippedReasonWords } from './step-fallback'

describe('a Step on a fallback', () => {
  it('names the Harness and model it ran on and why its first choice was passed over', () => {
    expect(
      stepFallbackWords({
        harness: 'claude',
        model: 'opus',
        firstChoice: { harness: 'pi', model: 'gpt-6.2-sol', reason: 'out_of_quota' }
      })
    ).toBe('Fallback: claude · opus. First choice pi · gpt-6.2-sol: out of quota')
    expect(skippedReasonWords.no_toolless_mode).toBe('does not support tool-less sandboxed mode')
  })

  it('tells a model no one reported, a first choice on its Harness’s default, and an effort apart', () => {
    expect(
      stepFallbackWords({ harness: 'pi', effort: 'low', firstChoice: { effort: 'high', reason: 'not_on_runner' } })
    ).toBe(
      'Fallback: pi · model not reported · low effort. First choice the Runner’s default Harness · its Harness’s default model · high effort: not on this Runner'
    )
  })
})

describe('a model a session names', () => {
  it.each(['claude-opus-4-5-20251101', 'gpt-5.1-codex', 'openrouter/meta-llama/llama-3:free', 'claude-sonnet-4[1m]'])(
    'keeps the identifier %s',
    named => expect(reportedModelName(named)).toBe(named)
  )

  it.each([
    'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789',
    'glpat-abcdefghijklmnopqrst',
    'https://user:hunter2@models.example/opus',
    'opus\u001b[2J',
    'opus\nKitman: forged line',
    'model with spaces',
    '<synthetic>',
    'x'.repeat(201)
  ])('withholds %j', named => expect(reportedModelName(named)).toBeUndefined())
})
