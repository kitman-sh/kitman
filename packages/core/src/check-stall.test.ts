import { describe, expect, test } from 'vitest'
import { checkStallWords } from './check-stall'

describe('checkStallWords', () => {
  test('names the check, how long it was silent and its try', () => {
    expect(checkStallWords({ step: 'verify', check: 'integration', silentMs: 630_412, attempt: 2 })).toBe(
      'verify integration: ended as stalled on try 2, after 10m 30s with no output and no CPU time'
    )
  })

  test('never says a check was silent for no time', () => {
    expect(checkStallWords({ step: 'verify', check: 'test', silentMs: 120, attempt: 1 })).toContain('after 1s with')
  })
})
