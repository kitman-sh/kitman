import { describe, expect, test } from 'vitest'
import { getTableName } from 'drizzle-orm'
import { scheduleCursors, scheduleFireLedger, scheduleVersions } from './schedule'

describe('Schedule storage', () => {
  test('separates immutable versions from mutable cursor and append-only fire ledger', () => {
    expect(getTableName(scheduleVersions)).toBe('schedule_versions')
    expect(getTableName(scheduleFireLedger)).toBe('schedule_fire_ledger')
    expect(getTableName(scheduleCursors)).toBe('schedule_cursors')
    expect(scheduleVersions.loopId.name).toBe('loop_id')
    expect(scheduleVersions.definitionDigest.name).toBe('definition_digest')
    expect(scheduleFireLedger.fireKey.name).toBe('fire_key')
    expect(scheduleFireLedger.disposition.name).toBe('disposition')
    expect(scheduleCursors.resourceVersion.name).toBe('resource_version')
  })
})
