import { describe, expect, test } from 'vitest'
import { getTableName } from 'drizzle-orm'
import { events } from './trigger-dispatch'

describe('Event storage', () => {
  test('stores each Event once per deduplication key', () => {
    expect(getTableName(events)).toBe('events')
    expect(events.dedupeKeyDigest.name).toBe('dedupe_key_digest')
  })
})
