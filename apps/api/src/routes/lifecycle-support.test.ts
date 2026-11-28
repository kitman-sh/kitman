import { describe, expect, test } from 'vitest'
import { expectedResourceVersion } from './lifecycle-support'

describe('lifecycle resource versions', () => {
  test('accepts zero when activating an alias for the first time', () => {
    expect(expectedResourceVersion(new Request('http://localhost', { headers: { 'if-match': '0' } }))).toBe(0)
  })
})
