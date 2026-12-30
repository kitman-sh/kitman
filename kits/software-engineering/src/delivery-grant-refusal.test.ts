import { describe, expect, it } from 'bun:test'
import { StepFailed } from '@kitman-sh/sdk/loop'
import { isCrossMissionMergeRefusal, isGrantRefusal, mergeGrantFallback } from './delivery-grant-refusal'

const refused = (reason: string, code: string | undefined = 'DeliveryGrantRequired') =>
  new StepFailed({ step: 'merge', reason, ...(code === undefined ? undefined : { code }) })

describe('delivery-grant-refusal', () => {
  const crossMissionCases = [
    '1 in the Mission "Other"',
    '1 in another Mission',
    '2 in no Mission',
    '1 in a Mission Kitman cannot tell'
  ] as const

  it.each(crossMissionCases)('detects cross-Mission merge refusals (%s)', detail => {
    const error = refused(
      `This merge needs a person's approval or a live delivery grant: it also merges work outside this Mission (Tasks: ${detail})`
    )

    expect(isGrantRefusal(error)).toBe(true)
    expect(isCrossMissionMergeRefusal(error)).toBe(true)
  })

  it.each([
    {
      label: 'expired grant',
      error: refused(
        "This merge needs a person's approval or a live delivery grant: the Mission's delivery grant has expired"
      )
    },
    {
      label: 'revoked grant',
      error: refused(
        "This merge needs a person's approval or a live delivery grant: the Mission's delivery grant was revoked"
      )
    },
    {
      label: 'missing grant',
      error: refused("This merge needs a person's approval or a live delivery grant: the Mission has no delivery grant")
    },
    {
      label: 'cross-Mission tag refusal',
      error: refused(
        'This tag needs a person\'s approval or a live delivery grant: it also ships work outside this Mission (Tasks: 1 in the Mission "Other")'
      )
    },
    {
      label: 'unknown ChangeRequest refusal',
      error: refused(
        "This merge needs a person's approval or a live delivery grant: Kitman could not tell which ChangeRequest it merges"
      )
    },
    {
      label: 'different StepFailed code',
      error: refused('it also merges work outside this Mission (Tasks: 1 in another Mission)', 'OtherError')
    }
  ])('does not treat $label as a cross-Mission merge refusal', ({ error }) => {
    expect(isCrossMissionMergeRefusal(error)).toBe(false)
  })

  it('does not treat a non-StepFailed error as a grant refusal', () => {
    expect(isGrantRefusal(new Error('it also merges work outside this Mission (Tasks: 1 in another Mission)'))).toBe(
      false
    )
  })

  it('recommends Wait with distinct copy for cross-Mission merge refusals', () => {
    const reason =
      'This merge needs a person\'s approval or a live delivery grant: it also merges work outside this Mission (Tasks: 1 in the Mission "Other")'

    const fallback = mergeGrantFallback('main', 'abc123', refused(reason))

    expect(fallback.recommended).toBe('Wait')
    expect(fallback.recommendationReason).toContain('work outside this Mission')
    expect(fallback.prompt).toContain('this merge brings work outside this Mission')
    expect(fallback.prompt).toContain(reason)
    expect(fallback.prompt).not.toContain('no longer covers the merge')
    expect(fallback.ready).toBe(
      'Ready to merge, but this merge brings work outside this Mission; left for a person to merge'
    )
  })

  it.each([
    "This merge needs a person's approval or a live delivery grant: the Mission's delivery grant has expired",
    "This merge needs a person's approval or a live delivery grant: the Mission's delivery grant was revoked",
    "This merge needs a person's approval or a live delivery grant: the Mission has no delivery grant"
  ])('preserves existing copy and recommends Merge for other grant refusals (%s)', reason => {
    const fallback = mergeGrantFallback('main', 'abc123', refused(reason))

    expect(fallback).toEqual({
      prompt: `The ChangeRequest is ready to merge into main at abc123, but the Mission's delivery grant no longer covers the merge: ${reason}\n\nMerge now?`,
      recommended: 'Merge',
      recommendationReason: 'It passed everything a merge waits for; only the delivery grant is missing.',
      ready: "Ready to merge, but the Mission's delivery grant no longer covers the merge; left for a person to merge"
    })
  })
})
