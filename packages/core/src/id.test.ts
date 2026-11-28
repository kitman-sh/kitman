import { describe, expect, test } from 'vitest'
import { createId } from './id'

const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('createId', () => {
  test('returns a raw uuidv7 string', () => {
    const id = createId()

    expect(id).toMatch(UUID_V7_PATTERN)
    expect(id).not.toContain('_')
  })

  test('generates unique IDs', () => {
    const ids = new Set(Array.from({ length: 100 }, () => createId()))

    expect(ids.size).toBe(100)
  })
})
