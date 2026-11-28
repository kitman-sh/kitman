import type { ScheduleVersion } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { scheduleRenameBody, scheduleRuleLabel } from './schedule'

const version: ScheduleVersion = {
  contractVersion: 'schedule.v1',
  id: 'version-1',
  scheduleId: 'schedule-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  loopId: 'triage',
  name: 'Triage',
  version: 3,
  status: 'published',
  timezone: 'UTC',
  rule: { cron: '*/15 * * * *' },
  misfirePolicy: 'skip',
  overlapPolicy: 'skip',
  maxCatchUp: 5,
  input: { scope: 'all' },
  inputSchemaRef: { kind: 'typebox_ref', name: 'ScheduledInput' },
  createdAt: '2026-10-01T00:00:00.000Z'
}

describe('the Schedules page', () => {
  test('reads cron and calendar rules', () => {
    expect(scheduleRuleLabel({ cron: '*/15 * * * *' })).toBe('cron */15 * * * *')
    expect(scheduleRuleLabel({ frequency: 'daily', hour: 2, minute: 5 })).toBe('daily at 02:05')
    expect(scheduleRuleLabel({ frequency: 'weekly', hour: 9, minute: 0, daysOfWeek: [1, 3] })).toBe(
      'weekly on Mon, Wed at 09:00'
    )
  })

  test('renames a Schedule by publishing its current version under the new name', () => {
    expect(scheduleRenameBody(version, 'Defect triage')).toEqual({
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      loopId: 'triage',
      name: 'Defect triage',
      timezone: 'UTC',
      rule: { cron: '*/15 * * * *' },
      misfirePolicy: 'skip',
      overlapPolicy: 'skip',
      maxCatchUp: 5,
      status: 'published',
      input: { scope: 'all' },
      inputSchemaRef: { kind: 'typebox_ref', name: 'ScheduledInput' }
    })
  })
})
