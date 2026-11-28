import { describe, expect, it } from 'vitest'
import { digestSha256, hmacSha256, timingSafeEqualText } from './crypto'

describe('crypto', () => {
  it('digests and signs multi-part input like a single concatenated input', () => {
    expect(digestSha256(['ab', 'c'], 'hex')).toBe(digestSha256('abc', 'hex'))
    expect(digestSha256('abc', 'hex')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(hmacSha256('key', ['a', new TextEncoder().encode('b')], 'base64url')).toBe(
      hmacSha256('key', 'ab', 'base64url')
    )
  })

  it('compares text in constant time and rejects different lengths', () => {
    expect(timingSafeEqualText('same', 'same')).toBe(true)
    expect(timingSafeEqualText('same', 'sam')).toBe(false)
  })
})
