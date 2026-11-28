import { describe, expect, test } from 'vitest'
import { decodeSignedCompactCursor, encodeSignedCompactCursor } from './signed-compact-cursor'

describe('signed compact cursor interface', () => {
  test('preserves the established JSON, base64url, framing, and truncated signature wire format', () => {
    const cursor = encodeSignedCompactCursor(
      { v: 1, d: 'p', w: 'workspace-1', a: 'zm5t8gZAoQilCO20O-su-8', r: 'admin', m: 'member-1', l: 50, i: 'project-9' },
      'golden-secret',
      'scope-directory-cursor:v1'
    )

    expect(cursor).toBe(
      'eyJ2IjoxLCJkIjoicCIsInciOiJ3b3Jrc3BhY2UtMSIsImEiOiJ6bTV0OGdaQW9RaWxDTzIwTy1zdS04IiwiciI6ImFkbWluIiwibSI6Im1lbWJlci0xIiwibCI6NTAsImkiOiJwcm9qZWN0LTkifQ.aS-I5_1-NnOaSxOi7Z0rS5'
    )
    expect(decodeSignedCompactCursor(cursor, 'golden-secret', 'scope-directory-cursor:v1')).toEqual({
      v: 1,
      d: 'p',
      w: 'workspace-1',
      a: 'zm5t8gZAoQilCO20O-su-8',
      r: 'admin',
      m: 'member-1',
      l: 50,
      i: 'project-9'
    })
  })

  test('rejects invalid framing, signatures, domains, and JSON without throwing', () => {
    const cursor = encodeSignedCompactCursor({ v: 1 }, 'secret', 'domain:v1')

    expect(decodeSignedCompactCursor('', 'secret', 'domain:v1')).toBeUndefined()
    expect(decodeSignedCompactCursor(`${cursor}.extra`, 'secret', 'domain:v1')).toBeUndefined()
    expect(decodeSignedCompactCursor(`${cursor.slice(0, -1)}x`, 'secret', 'domain:v1')).toBeUndefined()
    expect(decodeSignedCompactCursor(cursor, 'secret', 'other:v1')).toBeUndefined()
    expect(decodeSignedCompactCursor('bm90LWpzb24.bogus', 'secret', 'domain:v1')).toBeUndefined()
  })
})
