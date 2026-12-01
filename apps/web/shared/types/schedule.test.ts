import type { ScheduleVersion } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { scheduleRenameBody, scheduleTimes } from './schedule'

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
  test('shows a calendar rule at the viewer’s time, and at UTC for the hover', () => {
    const now = new Date('2026-12-01T12:00:00.000Z')

    expect(
      scheduleTimes(
        { rule: { frequency: 'weekly', daysOfWeek: [1], hour: 9, minute: 0 }, timezone: 'UTC' },
        { now, timeZone: 'Europe/Copenhagen' }
      )
    ).toEqual({ shown: 'weekly on Mon at 10:00', utc: 'weekly on Mon at 09:00 UTC' })
    expect(
      scheduleTimes(
        { rule: { frequency: 'daily', hour: 23, minute: 30 }, timezone: 'America/New_York' },
        { now, timeZone: 'Europe/Copenhagen' }
      )
    ).toEqual({ shown: 'daily at 05:30', utc: 'daily at 04:30 UTC' })
  })

  test('moves a weekly rule to the viewer’s day when their time crosses midnight', () => {
    expect(
      scheduleTimes(
        { rule: { frequency: 'weekly', daysOfWeek: [1, 5], hour: 23, minute: 0 }, timezone: 'UTC' },
        { now: new Date('2026-12-01T12:00:00.000Z'), timeZone: 'Asia/Tokyo' }
      )
    ).toEqual({ shown: 'weekly on Tue, Sat at 08:00', utc: 'weekly on Mon, Fri at 23:00 UTC' })
  })

  test('steps by calendar days in the rule’s timezone across a daylight-saving change', () => {
    const sunday = {
      rule: { frequency: 'weekly' as const, daysOfWeek: [0, 6], hour: 8, minute: 0 },
      timezone: 'Europe/Copenhagen'
    }

    expect(
      scheduleTimes(sunday, { now: new Date('2026-03-28T22:30:00.000Z'), timeZone: 'Europe/Copenhagen' }).shown
    ).toBe('weekly on Sun, Sat at 08:00')
    expect(
      scheduleTimes(sunday, { now: new Date('2026-10-24T22:30:00.000Z'), timeZone: 'Europe/Copenhagen' }).shown
    ).toBe('weekly on Sun, Sat at 08:00')
  })

  test('shows a daily rule at today’s time, not at the time after a coming daylight-saving change', () => {
    expect(
      scheduleTimes(
        { rule: { frequency: 'daily', hour: 9, minute: 0 }, timezone: 'UTC' },
        { now: new Date('2026-03-23T06:00:00.000Z'), timeZone: 'Europe/Copenhagen' }
      ).shown
    ).toBe('daily at 10:00')
  })

  test('says a weekly rule without days runs on no days', () => {
    expect(
      scheduleTimes(
        { rule: { frequency: 'weekly', hour: 9, minute: 0 }, timezone: 'UTC' },
        { now: new Date('2026-12-01T12:00:00.000Z'), timeZone: 'UTC' }
      ).shown
    ).toBe('weekly on no days')
  })

  test('shows the rule as written in a timezone Intl does not know', () => {
    expect(
      scheduleTimes(
        { rule: { frequency: 'weekly', daysOfWeek: [1, 3], hour: 9, minute: 5 }, timezone: 'Mars/Olympus' },
        { now: new Date('2026-12-01T12:00:00.000Z'), timeZone: 'UTC' }
      )
    ).toEqual({
      shown: 'weekly on Mon, Wed at 09:05 in Mars/Olympus',
      utc: 'weekly on Mon, Wed at 09:05 in Mars/Olympus'
    })
  })

  test('leaves a cron rule in its own timezone, which it is read in', () => {
    expect(
      scheduleTimes(
        { rule: { cron: '0 2 * * *' }, timezone: 'Europe/Copenhagen' },
        { now: new Date(), timeZone: 'UTC' }
      )
    ).toEqual({ shown: 'cron 0 2 * * * in Europe/Copenhagen', utc: 'cron 0 2 * * * in Europe/Copenhagen' })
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
