import { describe, expect, test } from 'vitest'
import { constraintSpelling } from './run-intent'

describe('constraintSpelling', () => {
  test('spells a semantic constraint as its text, and a rule as the spelling that makes it again', () => {
    expect(
      constraintSpelling({ id: 'c1', text: 'Keep the API', kind: 'semantic', severity: 'block', source: 'human' })
    ).toBe('Keep the API')
    expect(
      constraintSpelling({
        id: 'c2',
        text: 'Do not touch a/**, b/*.ts',
        kind: 'rule',
        severity: 'block',
        source: 'launch',
        rule: { kind: 'protected_paths', globs: ['a/**', 'b/*.ts'] }
      })
    ).toBe('rule:protected_paths:a/**,b/*.ts')
  })
})
