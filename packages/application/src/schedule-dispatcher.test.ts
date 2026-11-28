import { canonicalSha256, scheduleTriggerIngress, type ScheduleCandidate, type ScheduleVersion } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { validateTriggerIngress } from './event.service'
import { scheduleIngressForDecision } from './schedule-dispatcher'

const version: ScheduleVersion = {
  contractVersion: 'schedule.v1',
  id: 'version-1',
  scheduleId: 'schedule-1',
  workspaceId: 'workspace-1',
  version: 1,
  status: 'published',
  timezone: 'UTC',
  rule: { frequency: 'daily', hour: 10, minute: 0 },
  misfirePolicy: 'catch_up',
  overlapPolicy: 'allow',
  maxCatchUp: 2,
  createdAt: '2026-01-01T00:00:00.000Z'
}

const candidate: ScheduleCandidate = {
  fireKey: canonicalSha256({ fire: 1 }),
  scheduleId: 'schedule-1',
  scheduleVersion: 1,
  bindingId: 'binding-1',
  timezone: 'UTC',
  localDate: '2026-07-12',
  localTime: '10:00:00',
  fold: 0,
  scheduledAt: '2026-07-12T10:00:00.000Z',
  resolution: 'unique'
}

describe('Schedule dispatcher boundary', () => {
  test('maps only admitted decisions to dispatcher ingress and never exposes run creation', () => {
    const ingress = scheduleIngressForDecision({
      version,
      candidate,
      disposition: 'catch_up',
      loopId: 'loop-1',
      receivedAt: '2026-07-12T11:00:00.000Z'
    })

    expect(ingress.event.source.kind).toBe('schedule')

    if (ingress.event.source.kind !== 'schedule') throw new Error('Expected schedule source')
    const scheduleSource = ingress.event.source
    expect(scheduleSource.misfireDisposition).toBe('catch_up')
    expect(Object.keys(ingress)).toEqual(['event'])
    expect(scheduleTriggerIngress).toBeTypeOf('function')
    expect(
      validateTriggerIngress({
        ingress,
        authorization: { workspaceId: version.workspaceId, trustedSource: true, canWrite: true }
      })
    ).toEqual(ingress.event)

    const teamIngress = scheduleIngressForDecision({
      version: { ...version, teamId: 'team-1' },
      candidate,
      disposition: 'catch_up',
      loopId: 'loop-1',
      receivedAt: '2026-07-12T11:00:00.000Z'
    })

    expect(teamIngress.event.teamId).toBe('team-1')
    expect(() =>
      validateTriggerIngress({
        ingress: {
          event: {
            ...ingress.event,
            source: { ...scheduleSource, fireIndex: 'b'.repeat(64) }
          }
        },
        authorization: { workspaceId: version.workspaceId, trustedSource: true, canWrite: true }
      })
    ).toThrow('scheduler evidence')
  })
})
