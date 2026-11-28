import { describe, expect, test } from 'vitest'
import { getTableName } from 'drizzle-orm'
import { redactionFindings, redactionWaivers } from './redaction'

describe('durable redaction persistence', () => {
  test('stores immutable findings and append-only waivers separately', () => {
    expect(getTableName(redactionFindings)).toBe('redaction_findings')
    expect(getTableName(redactionWaivers)).toBe('redaction_waivers')
    expect(redactionFindings).toHaveProperty('findingJson')
    expect(redactionWaivers).toHaveProperty('waiverJson')
    expect(redactionFindings).not.toHaveProperty('rawValue')
    expect(redactionWaivers).not.toHaveProperty('rawValue')
  })
})
