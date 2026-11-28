import { describe, expect, test } from 'vitest'
import { cannotStartWords } from './start-needs'

describe('cannotStartWords', () => {
  test('names what a person must choose for the Run', () => {
    expect(cannotStartWords({ missing: ['owner'] })).toBe('choose who owns its Run')
    expect(cannotStartWords({ missing: ['loop', 'repository', 'changeRequestId'] })).toBe(
      'choose a Loop, a repository and a ChangeRequest'
    )
    expect(cannotStartWords({ missing: ['baseBranch'] })).toBe('choose baseBranch')
    expect(cannotStartWords({ missing: [] })).toBe('choose what its Run needs')
  })

  test('gives the reason a launch failed for instead of its code', () => {
    expect(
      cannotStartWords({
        missing: ['change_request_repository_mismatch'],
        reason: 'The ChangeRequest is in another repository.'
      })
    ).toBe('The ChangeRequest is in another repository')
  })
})
