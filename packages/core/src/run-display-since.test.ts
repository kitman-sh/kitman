import { describe, expect, it } from 'vitest'
import { runDisplaySince, type RunDisplaySinceInput, type RunnerPresence } from './run-display-since'

const minute = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString()

const live = (from: number | null, until: number): RunnerPresence => ({
  from: from === null ? null : minute(from),
  until: minute(until),
  untilKnown: true
})

const queuedSince = (eligibleRunners: readonly RunnerPresence[], more: Partial<RunDisplaySinceInput> = {}) =>
  runDisplaySince({
    run: { status: 'running' },
    state: 'queued',
    own: { kind: 'queued', since: minute(1) },
    questionsBelow: {},
    eligibleRunners,
    now: minute(20),
    ...more
  })

describe('runDisplaySince', () => {
  it('follows replicas that overlap back to the first, past one whose start is unknown', () => {
    expect(queuedSince([live(10, 22), live(5, 12), live(0, 6), live(null, 11)])).toBe(minute(1))
    expect(queuedSince([live(10, 22), live(5, 12)])).toBe(minute(5))
    expect(queuedSince([live(10, 22), live(5, 12), live(null, 6)])).toBeNull()
    expect(queuedSince([live(10, 22), live(5, 12), live(null, 4)])).toBe(minute(5))
  })

  it('reads null where a Runner no longer eligible may have been live, and else what it knows', () => {
    expect(queuedSince([live(5, 22)], { othersEligibleUntil: minute(7) })).toBeNull()
    expect(queuedSince([live(5, 22)], { othersEligibleUntil: minute(4) })).toBe(minute(5))
    expect(queuedSince([live(0, 22)], { othersEligibleUntil: minute(7) })).toBe(minute(1))
    expect(queuedSince([live(0, 6)], { state: 'blocked', othersEligibleUntil: minute(7) })).toBeNull()
    expect(queuedSince([live(0, 6)], { state: 'blocked', othersEligibleUntil: minute(5) })).toBe(minute(6))
  })
})
