import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import { LoopReferenceSchema, canonicalJson, canonicalSha256 } from './loop-version'

describe('immutable Loop version canonicalization', () => {
  test('sorts object keys without changing array order', () => {
    expect(canonicalJson({ b: 2, a: { d: 4, c: 3 }, steps: ['first', 'second'] })).toBe(
      '{"a":{"c":3,"d":4},"b":2,"steps":["first","second"]}'
    )
  })

  test('produces a lower-case SHA-256 digest for canonical content', () => {
    expect(canonicalSha256({ b: 2, a: 1 })).toBe('43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777')
  })

  test('normalizes digest fields before hashing', () => {
    expect(canonicalJson({ definitionSha256: 'ABCDEF' })).toBe('{"definitionSha256":"abcdef"}')
    expect(canonicalSha256({ definitionSha256: 'ABCDEF' })).toBe(canonicalSha256({ definitionSha256: 'abcdef' }))
  })

  test('shares one portable stable Loop reference contract', () => {
    const reference = guard(LoopReferenceSchema)

    expect(reference({ loopId: 'loop-1', alias: 'stable' })).toBe(true)
    expect(reference({ loopId: 'loop-1', version: 1 })).toBe(true)
    expect(reference({ loopId: 'loop-1' })).toBe(false)
  })
})
