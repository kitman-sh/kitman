import { describe, expect, it } from '@effect/vitest'
import { acceptsGzip, negotiateEncoding } from './accept-encoding'

describe('acceptsGzip', () => {
  it('accepts gzip listed with a positive quality or none', () => {
    const headers = ['gzip', 'br, gzip', 'GZIP', 'gzip;q=0.5', 'br;q=1, gzip ; q=0.001', 'x-gzip']

    expect(headers.filter(header => !acceptsGzip(header))).toEqual([])
  })

  it('refuses gzip that is absent or has quality zero', () => {
    const headers = [null, undefined, '', 'br', 'identity', 'br, gzip;q=0', 'gzip;q=0.000', 'gzipped', '*']

    expect(headers.filter(header => acceptsGzip(header))).toEqual([])
  })
})

describe('negotiateEncoding', () => {
  const offered = ['zstd', 'br', 'gzip'] as const

  for (const [header, expected] of [
    ['gzip, br, zstd', 'zstd'],
    ['gzip, br', 'br'],
    ['zstd;q=0.1, br;q=0.5, gzip;q=0.9', 'gzip'],
    ['zstd;q=0, br;q=0.000', undefined],
    ['X-GZip ; Q=0.5', 'gzip'],
    ['*', 'zstd'],
    ['*, zstd;q=0', 'br'],
    ['*;q=0.2, gzip;q=0.8', 'gzip'],
    ['identity', undefined],
    ['', undefined],
    [null, undefined],
    [undefined, undefined]
  ] as const) {
    it(`selects ${expected} for "${header}"`, () => {
      expect(negotiateEncoding(header, offered)).toBe(expected)
    })
  }

  it('only considers offered codings', () => {
    expect(negotiateEncoding('zstd, gzip;q=0.1', ['br', 'gzip'])).toBe('gzip')
  })
})
