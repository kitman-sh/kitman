import { describe, expect, test } from 'vitest'
import {
  enumerateScheduleCandidates,
  fireIdentity,
  isScheduleRule,
  planSchedule,
  resolveLocalDateTime,
  scheduleDefinitionDigest,
  scheduleRuleText,
  scheduleTestCandidate,
  scheduleTriggerIngress,
  type ScheduleCandidate,
  type ScheduleRule,
  type ScheduleVersion
} from './schedule'

const version: ScheduleVersion = {
  contractVersion: 'schedule.v1',
  id: 'schedule-version-1',
  scheduleId: 'schedule-1',
  workspaceId: 'workspace-1',
  version: 1,
  status: 'published',
  timezone: 'America/New_York',
  rule: { frequency: 'daily', hour: 1, minute: 30 },
  misfirePolicy: 'catch_up',
  overlapPolicy: 'skip',
  maxCatchUp: 2,
  createdAt: '2026-01-01T00:00:00.000Z'
}

function candidate(overrides: Partial<ScheduleCandidate> = {}): ScheduleCandidate {
  return {
    fireKey: fireIdentity({
      scheduleId: version.scheduleId,
      scheduleVersion: version.version,
      bindingId: 'binding-1',
      localDate: '2026-11-01',
      localTime: '01:30:00',
      fold: 0
    }),
    scheduleId: version.scheduleId,
    scheduleVersion: version.version,
    bindingId: 'binding-1',
    timezone: version.timezone,
    localDate: '2026-11-01',
    localTime: '01:30:00',
    fold: 0,
    scheduledAt: '2026-11-01T05:30:00.000Z',
    resolution: 'unique',
    ...overrides
  }
}

describe('a Schedule rule in words', () => {
  test.each([
    [{ frequency: 'weekly', daysOfWeek: [1], hour: 9, minute: 0 }, 'Every Monday at 09:00'],
    [{ frequency: 'weekly', daysOfWeek: [0, 5, 1], hour: 17, minute: 5 }, 'Every Monday, Friday and Sunday at 17:05'],
    [{ frequency: 'weekly', daysOfWeek: [5, 4, 3, 2, 1], hour: 8, minute: 0 }, 'Every weekday at 08:00'],
    [{ frequency: 'weekly', daysOfWeek: [0, 1, 2, 3, 4, 5, 6], hour: 8, minute: 0 }, 'Every day at 08:00'],
    [{ frequency: 'weekly', hour: 8, minute: 0 }, 'Never: it names no day'],
    [{ frequency: 'daily', hour: 0, minute: 30, second: 15 }, 'Every day at 00:30:15'],
    [{ cron: '0 9 * * 1' }, 'Every Monday at 09:00'],
    [{ cron: '0 9 * * 7' }, 'Every Sunday at 09:00'],
    [{ cron: '0 9,17 * * 1-5' }, 'Every weekday at 09:00 and 17:00'],
    [{ cron: '30 6 1,22 * *' }, 'On the 1st and 22nd of every month at 06:30'],
    [{ cron: '0 * * * *' }, 'Every hour at :00'],
    [{ cron: '*/15 * * * *' }, 'On cron */15 * * * *'],
    [{ cron: '0 9 1 * 1' }, 'On cron 0 9 1 * 1'],
    [{ cron: '0 9 * 1 *' }, 'On cron 0 9 * 1 *'],
    [{ cron: '99 9 * * *' }, 'On cron 99 9 * * *']
  ] satisfies [ScheduleRule, string][])('%j reads %s', (rule, text) => {
    expect(scheduleRuleText(rule)).toBe(text)
  })
})

describe('schedule time resolution', () => {
  test('returns no instant for a DST gap', () => {
    expect(resolveLocalDateTime('America/New_York', '2026-03-08', '02:30:00')).toEqual({
      kind: 'gap',
      instants: []
    })
  })

  test('returns both instants for a DST fold', () => {
    const result = resolveLocalDateTime('America/New_York', '2026-11-01', '01:30:00')
    expect(result.kind).toBe('fold')
    expect(result.instants.map(value => value.toISOString())).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-01T06:30:00.000Z'
    ])
  })

  test('enumerates only in-window gap and fold candidates', () => {
    const gap = enumerateScheduleCandidates({
      version: { ...version, rule: { frequency: 'daily', hour: 2, minute: 30 } },
      bindingId: 'binding-1',
      from: '2026-03-08T00:00:00.000Z',
      to: '2026-03-09T00:00:00.000Z'
    })

    expect(gap).toHaveLength(1)
    expect(gap[0]?.resolution).toBe('gap')

    const fold = enumerateScheduleCandidates({
      version,
      bindingId: 'binding-1',
      from: '2026-11-01T04:00:00.000Z',
      to: '2026-11-01T07:00:00.000Z'
    })

    expect(fold.map(candidate => candidate.scheduledAt)).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-01T06:30:00.000Z'
    ])
  })
})

describe('cron Schedule rules', () => {
  const at = (cron: string, from: string, to: string, timezone = 'UTC') =>
    enumerateScheduleCandidates({
      version: { ...version, timezone, rule: { cron } },
      bindingId: 'binding-1',
      from,
      to
    }).map(found => found.scheduledAt)

  test('fires every quarter hour', () => {
    expect(at('*/15 * * * *', '2026-05-04T10:00:00.000Z', '2026-05-04T11:00:00.000Z')).toEqual([
      '2026-05-04T10:00:00.000Z',
      '2026-05-04T10:15:00.000Z',
      '2026-05-04T10:30:00.000Z',
      '2026-05-04T10:45:00.000Z'
    ])
  })

  test('takes ranges, lists and weekdays in the Schedule timezone', () => {
    // 2026-05-04 is a Monday.
    expect(at('0 9-10 * * 1,3', '2026-05-04T00:00:00.000Z', '2026-05-07T00:00:00.000Z', 'Europe/Copenhagen')).toEqual([
      '2026-05-04T07:00:00.000Z',
      '2026-05-04T08:00:00.000Z',
      '2026-05-06T07:00:00.000Z',
      '2026-05-06T08:00:00.000Z'
    ])
  })

  test('fires when either a restricted day of month or day of week matches, as cron does', () => {
    expect(at('0 12 1 * 0', '2026-05-01T00:00:00.000Z', '2026-05-11T00:00:00.000Z')).toEqual([
      '2026-05-01T12:00:00.000Z',
      '2026-05-03T12:00:00.000Z',
      '2026-05-10T12:00:00.000Z'
    ])
  })

  test('treats a stepped wildcard day field as unrestricted, so only the other one restricts', () => {
    // 2026-05-04 is a Monday.
    expect(at('0 12 */1 * 1', '2026-05-04T00:00:00.000Z', '2026-05-07T00:00:00.000Z')).toEqual([
      '2026-05-04T12:00:00.000Z'
    ])
  })

  test('keeps a stepped wildcard day field stepping', () => {
    expect(at('0 12 */10 * *', '2026-05-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')).toEqual([
      '2026-05-01T12:00:00.000Z',
      '2026-05-11T12:00:00.000Z',
      '2026-05-21T12:00:00.000Z',
      '2026-05-31T12:00:00.000Z'
    ])
  })

  test.each(['* * * *', '60 * * * *', '* 24 * * *', '*/0 * * * *', '5-1 * * * *', 'a * * * *', '* * 0 * *'])(
    'rejects %s',
    cron => expect(isScheduleRule({ cron })).toBe(false)
  )

  test('accepts a calendar rule and a valid cron', () => {
    expect(isScheduleRule({ frequency: 'daily', hour: 2, minute: 0 })).toBe(true)
    expect(isScheduleRule({ cron: '*/15 * * * 7' })).toBe(true)
  })
})

describe('schedule fire identity and planning', () => {
  test('creates an idempotent immediate candidate without reusing the calendar binding', () => {
    const first = scheduleTestCandidate({
      version,
      idempotencyKey: 'test-schedule-1',
      requestedAt: '2026-11-01T06:30:00.000Z'
    })

    expect(first).toMatchObject({
      scheduleId: version.scheduleId,
      scheduleVersion: version.version,
      timezone: version.timezone,
      localDate: '2026-11-01',
      localTime: '01:30:00',
      fold: 1,
      scheduledAt: '2026-11-01T06:30:00.000Z',
      resolution: 'fold'
    })
    expect(
      scheduleTestCandidate({ version, idempotencyKey: 'test-schedule-1', requestedAt: '2026-11-01T06:30:00.000Z' })
    ).toEqual(first)
    expect(
      scheduleTestCandidate({ version, idempotencyKey: 'test-schedule-2', requestedAt: '2026-11-01T06:30:00.000Z' })
        .bindingId
    ).not.toBe(first.bindingId)
  })

  test('hashes the immutable schedule definition independently from its version identity', () => {
    const digest = scheduleDefinitionDigest(version)
    expect(digest).toMatch(/^[a-f0-9]{64}$/)

    const sameDefinition = {
      timezone: version.timezone,
      rule: version.rule,
      misfirePolicy: version.misfirePolicy,
      overlapPolicy: version.overlapPolicy,
      maxCatchUp: version.maxCatchUp,
      ...(version.misfireGraceSeconds === undefined ? undefined : { misfireGraceSeconds: version.misfireGraceSeconds })
    }

    expect(scheduleDefinitionDigest(sameDefinition)).toBe(digest)
    expect(scheduleDefinitionDigest({ ...sameDefinition, maxCatchUp: 3 })).not.toBe(digest)
    expect(scheduleDefinitionDigest({ ...sameDefinition, loopId: 'loop-a' })).not.toBe(
      scheduleDefinitionDigest({ ...sameDefinition, loopId: 'loop-b' })
    )
    expect(scheduleDefinitionDigest({ ...sameDefinition, status: 'disabled' })).not.toBe(
      scheduleDefinitionDigest({ ...sameDefinition, status: 'published' })
    )
  })

  test('is stable for retries and distinct across versions and folds', () => {
    const first = fireIdentity({
      scheduleId: 'schedule-1',
      scheduleVersion: 1,
      bindingId: 'binding-1',
      localDate: '2026-11-01',
      localTime: '01:30:00',
      fold: 0
    })

    expect(
      fireIdentity({
        scheduleId: 'schedule-1',
        scheduleVersion: 1,
        bindingId: 'binding-1',
        localDate: '2026-11-01',
        localTime: '01:30:00',
        fold: 0
      })
    ).toBe(first)
    expect(
      fireIdentity({
        scheduleId: 'schedule-1',
        scheduleVersion: 2,
        bindingId: 'binding-1',
        localDate: '2026-11-01',
        localTime: '01:30:00',
        fold: 0
      })
    ).not.toBe(first)
    expect(
      fireIdentity({
        scheduleId: 'schedule-1',
        scheduleVersion: 1,
        bindingId: 'binding-1',
        localDate: '2026-11-01',
        localTime: '01:30:00',
        fold: 1
      })
    ).not.toBe(first)
  })

  test('treats a late fire inside the configured grace window as on-time', () => {
    const decisions = planSchedule({
      version: { ...version, misfireGraceSeconds: 120 },
      candidates: [candidate({ scheduledAt: '2026-11-01T06:59:00.000Z' })],
      now: '2026-11-01T07:00:00.000Z',
      cursor: {}
    })

    expect(decisions[0]?.disposition).toBe('on_time')
  })

  test('gives every gap and bounded catch-up fire an explicit disposition', () => {
    const decisions = planSchedule({
      version,
      candidates: [
        candidate({ resolution: 'gap', localDate: '2026-03-08', localTime: '02:30:00' }),
        candidate({ fireKey: 'fire-1', localDate: '2026-07-01', scheduledAt: '2026-07-01T05:30:00.000Z' }),
        candidate({ fireKey: 'fire-2', localDate: '2026-07-02', scheduledAt: '2026-07-02T05:30:00.000Z' }),
        candidate({ fireKey: 'fire-3', localDate: '2026-07-03', scheduledAt: '2026-07-03T05:30:00.000Z' })
      ],
      now: '2026-07-04T00:00:00.000Z',
      cursor: { lastEvaluatedAt: '2026-06-30T00:00:00.000Z' }
    })

    expect(decisions.map(decision => decision.disposition)).toEqual([
      'dst_gap_skipped',
      'catch_up',
      'overlap_skipped',
      'catch_up_bounded'
    ])
    expect(decisions.every(decision => decision.disposition !== undefined)).toBe(true)
  })

  test('creates dispatcher-only ingress with the stable fire identity', () => {
    const ingress = scheduleTriggerIngress({
      version,
      candidate: candidate(),
      loopId: 'loop-1',
      receivedAt: '2026-11-01T07:00:00.000Z',
      misfireDisposition: 'catch_up'
    })

    expect(ingress.event.id).toBe(ingress.event.deduplication.keyDigest)
    expect(ingress.event.source.kind).toBe('schedule')
    expect(ingress.event.source.kind === 'schedule' && ingress.event.source.misfireDisposition).toBe('catch_up')
    expect(ingress.event.auth.mode).toBe('scheduler')
  })

  test('does not admit an overlapping fire and remains restart-safe', () => {
    const input = {
      version: { ...version, maxCatchUp: 10 },
      candidates: [candidate({ fireKey: 'same-fire' })],
      now: '2026-11-01T07:00:00.000Z',
      cursor: { lastEvaluatedAt: '2026-10-31T00:00:00.000Z' },
      activeBindingRuns: new Set(['binding-1'])
    }

    const first = planSchedule(input)
    const second = planSchedule(input)
    expect(first).toEqual(second)
    expect(first[0]?.disposition).toBe('overlap_skipped')
    expect(first[0]?.shouldIngress).toBe(false)
  })

  test('admits only the first candidate in a non-overlapping batch', () => {
    const decisions = planSchedule({
      version: { ...version, overlapPolicy: 'skip', misfireGraceSeconds: 3_600 },
      candidates: [candidate({ fireKey: 'first' }), candidate({ fireKey: 'second' })],
      now: '2026-11-01T06:31:00.000Z',
      cursor: {}
    })

    expect(decisions.map(decision => [decision.fireKey, decision.disposition, decision.shouldIngress])).toEqual([
      ['first', 'catch_up', true],
      ['second', 'overlap_skipped', false]
    ])
  })
})
