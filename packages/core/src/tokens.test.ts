import { describe, expect, it } from '@effect/vitest'
import * as Schema from 'effect/Schema'
import { TokenTotal, tokenCountWords, tokenTotal } from './tokens'

describe('a token total', () => {
  it('adds counts past what a JSON number holds exactly, and keeps each digit', () => {
    const most = Number.MAX_SAFE_INTEGER

    const total = tokenTotal([
      { input: most, output: 1, cached: 0 },
      undefined,
      { input: most, output: '2', cached: 0 }
    ])

    expect(total).toEqual({ input: '18014398509481982', output: '3', cached: '0' })
    expect(Schema.is(TokenTotal)(total)).toBe(true)
    expect(tokenCountWords(total?.input ?? '')).toBe('18,014,398,509,481,982')
  })

  it('is none when nothing reported any', () => {
    expect(tokenTotal([undefined])).toBeUndefined()
  })
})
