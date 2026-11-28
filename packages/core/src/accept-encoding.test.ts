import { describe, expect, it } from '@effect/vitest'
import { acceptsGzip } from './accept-encoding'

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
