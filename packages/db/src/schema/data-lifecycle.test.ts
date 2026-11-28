import { getTableName } from 'drizzle-orm'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { describe, expect, test } from 'vitest'
import { lifecycleCases, lifecycleHolds, lifecycleResidue, lifecycleTombstones } from './data-lifecycle'

function index(table: Parameters<typeof getTableConfig>[0], name: string) {
  return getTableConfig(table).indexes.find(item => item.config.name === name)?.config
}

function check(table: Parameters<typeof getTableConfig>[0], name: string) {
  return getTableConfig(table).checks.find(item => item.name === name)
}

describe('data lifecycle schema', () => {
  test('keeps replay identity and tombstone precedence unique within a Workspace', () => {
    expect(getTableName(lifecycleCases)).toBe('lifecycle_cases')
    expect(index(lifecycleCases, 'lifecycle_cases_request_idempotency_uidx')?.unique).toBe(true)
    expect(index(lifecycleTombstones, 'lifecycle_tombstones_subject_workspace_uidx')?.unique).toBe(true)
  })

  test('records release replay identity and requires evidence for known residue', () => {
    expect(lifecycleHolds.releaseIdempotencyKey.name).toBe('release_idempotency_key')
    expect(lifecycleHolds.releaseRequestDigest.name).toBe('release_request_digest')
    expect(check(lifecycleResidue, 'lifecycle_residue_known_disposition_receipt_check')).toBeDefined()
  })
})
