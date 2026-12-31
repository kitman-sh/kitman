import { describe, expect, it } from 'bun:test'
import type { MissionStanding } from '@kitman-sh/sdk/loop'
import { deadlineRiskOf, healthOf, nextHealthChange } from './mission-health'

const day = 24 * 60 * 60 * 1000

const standing = (fields: Partial<MissionStanding> = {}): MissionStanding => ({
  at: '2026-12-10T10:00:00.000Z',
  status: 'active',
  targetDate: '2026-12-20',
  openTasks: 3,
  parked: [],
  leadTimes: { mission: 2 * day },
  ...fields
})

const undated = (fields: Partial<MissionStanding> = {}): MissionStanding => {
  const { targetDate: _, ...rest } = standing(fields)

  return rest
}

const health = (fields?: Partial<MissionStanding>) => healthOf(standing(fields)).health

describe("a Mission's health", () => {
  it('is on track while its open Tasks, at the median lead time, finish by its target date', () => {
    expect(healthOf(standing())).toEqual({
      health: 'on_track',
      reason: '3 open Tasks at the median lead time finish on 2026-12-16, by its target date 2026-12-20'
    })
  })

  it('is at risk when that forecast passes its target date', () => {
    expect(healthOf(standing({ openTasks: 6 }))).toEqual({
      health: 'at_risk',
      reason: '6 open Tasks at the median lead time finish on 2026-12-22, past its target date 2026-12-20'
    })
  })

  it('is at risk while a Task is parked by the PM, whatever its forecast and with no target date', () => {
    const parked = [{ id: 'task-1', key: 'KIT-1' }]

    expect(healthOf(standing({ parked }))).toEqual({ health: 'at_risk', reason: 'the PM parked KIT-1' })
    expect(healthOf(undated({ parked, leadTimes: {} })).health).toBe('at_risk')
  })

  it('names Tasks needing a person for undeliverable Kitman Feedback, even when also parked', () => {
    const parked = [{ id: 'task-1', key: 'KIT-1' }]

    expect(
      healthOf(
        standing({
          parked,
          needingPerson: [{ id: 'task-1', key: 'KIT-1', reason: 'Feedback is not configured on this control plane' }]
        })
      )
    ).toEqual({
      health: 'at_risk',
      reason: 'KIT-1 needs a person: its Kitman Feedback could not be delivered'
    })
    expect(
      healthOf(
        standing({
          needingPerson: [
            { id: 'task-1', key: 'KIT-1', reason: 'off' },
            { id: 'task-2', key: 'KIT-2', reason: 'off' }
          ]
        })
      )
    ).toEqual({
      health: 'at_risk',
      reason: 'KIT-1, KIT-2 need a person: their Kitman Feedback could not be delivered'
    })
  })

  it('is off track from the end of its target date, unless it completed', () => {
    expect(health({ at: '2026-12-20T23:59:59.999Z', openTasks: 0 })).toBe('on_track')
    expect(healthOf(standing({ at: '2026-12-21T00:00:00.000Z' }))).toEqual({
      health: 'off_track',
      reason: 'its target date 2026-12-20 passed before it was completed'
    })
    expect(health({ at: '2026-12-24T00:00:00.000Z', parked: [{ id: 'task-1', key: 'KIT-1' }] })).toBe('off_track')
    expect(health({ at: '2026-12-24T00:00:00.000Z', status: 'completed', openTasks: 0 })).toBe('on_track')
  })

  it("forecasts by its Teams' lead time only when its own Tasks give none", () => {
    expect(health({ leadTimes: { teams: 4 * day } })).toBe('at_risk')
    expect(health({ leadTimes: { teams: day } })).toBe('on_track')
    expect(health({ leadTimes: { mission: day, teams: 30 * day } })).toBe('on_track')
  })

  it('is never at risk by forecast with no lead time to go by, or with no target date', () => {
    expect(health({ leadTimes: {}, openTasks: 500 })).toBe('on_track')
    expect(healthOf(undated({ openTasks: 500 })).health).toBe('on_track')
  })
})

describe('a target date at risk', () => {
  it('tells how many open Tasks still fit, and a day a week past the forecast to move to', () => {
    expect(deadlineRiskOf(standing({ openTasks: 6 }))).toEqual({
      targetDate: '2026-12-20',
      reason: '6 open Tasks at the median lead time finish on 2026-12-22, past its target date 2026-12-20',
      passed: false,
      openTasks: 6,
      fitting: 5,
      moveTo: '2026-12-29'
    })
    expect(deadlineRiskOf(standing({ at: '2026-12-21T00:00:00.000Z', leadTimes: {} }))).toMatchObject({
      passed: true,
      fitting: 0,
      moveTo: '2026-12-28'
    })
  })

  it('is none while the forecast holds, whatever the PM parked, without a target date, or when not active', () => {
    expect(
      deadlineRiskOf(
        standing({
          openTasks: 6,
          needingPerson: [{ id: 'task-1', key: 'KIT-1', reason: 'Feedback is not configured on this control plane' }]
        })
      )
    ).toEqual({
      targetDate: '2026-12-20',
      reason: '6 open Tasks at the median lead time finish on 2026-12-22, past its target date 2026-12-20',
      passed: false,
      openTasks: 6,
      fitting: 5,
      moveTo: '2026-12-29'
    })
    expect(deadlineRiskOf(standing({ parked: [{ id: 'task-1', key: 'KIT-1' }] }))).toBeUndefined()
    expect(deadlineRiskOf(undated({ openTasks: 60 }))).toBeUndefined()
    expect(deadlineRiskOf(standing({ status: 'paused', openTasks: 60 }))).toBeUndefined()
  })
})

describe('the next moment health changes with nothing else happening', () => {
  it('is when the forecast passes the target date, then the end of the target date', () => {
    expect(nextHealthChange(standing())).toBe('2026-12-15T00:00:00.000Z')
    expect(health({ at: '2026-12-14T23:59:59.999Z' })).toBe('on_track')
    expect(health({ at: '2026-12-15T00:00:00.000Z' })).toBe('at_risk')
    expect(nextHealthChange(standing({ at: '2026-12-15T00:00:00.000Z' }))).toBe('2026-12-21T00:00:00.000Z')
  })

  it('is the end of the target date with no lead time to go by', () => {
    expect(nextHealthChange(standing({ leadTimes: {} }))).toBe('2026-12-21T00:00:00.000Z')
  })

  it('is none past the target date, with no target date, or once completed', () => {
    expect(nextHealthChange(standing({ at: '2026-12-21T00:00:00.000Z' }))).toBeUndefined()
    expect(nextHealthChange(undated())).toBeUndefined()
    expect(nextHealthChange(standing({ status: 'completed' }))).toBeUndefined()
  })
})
