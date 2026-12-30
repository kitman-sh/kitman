import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import { projectMissionStatus, type MissionStatusInput } from './mission-status'
import { MissionProjectedStatus } from './projected-status'

const day = (date: number) => `2026-10-${String(date).padStart(2, '0')}T10:00:00.000Z`

const projected = (input: Partial<MissionStatusInput> = {}) => {
  const status = projectMissionStatus({
    missionId: 'launch',
    status: 'active',
    statusSince: day(2),
    tasks: { completed: 59, total: 81, waitingForRelease: 0 },
    work: { kind: 'open', since: day(3) },
    updates: [],
    mayComplete: true,
    ...input
  })

  expect(Schema.is(MissionProjectedStatus)(status)).toBe(true)

  return status
}

const allDone = {
  tasks: { completed: 12, total: 12, waitingForRelease: 0 },
  work: { kind: 'done', since: day(5) }
} as const

const update = (health: MissionStatusInput['updates'][number]['health'], date: number) => ({
  health,
  postedAt: day(date)
})

describe('projectMissionStatus', () => {
  test('shows a canceled Mission as it is', () => {
    expect(projected({ status: 'canceled', ...allDone })).toEqual({
      entity: 'mission',
      kind: 'canceled',
      role: 'stopped',
      word: 'Canceled',
      since: day(2),
      facts: { tasksDone: 12, tasksTotal: 12 }
    })
  })

  test('shows a completed Mission done, naming its reopened Tasks and never offering to complete it again', () => {
    expect(projected({ status: 'completed', ...allDone })).toEqual({
      entity: 'mission',
      kind: 'completed',
      role: 'success',
      word: 'Done',
      since: day(2),
      facts: { tasksDone: 12, tasksTotal: 12 }
    })

    const reopened = projected({ status: 'completed', tasks: { completed: 11, total: 12, waitingForRelease: 0 } })

    expect(reopened).toMatchObject({ kind: 'completed', reason: '1 Task reopened' })
    expect(reopened).not.toHaveProperty('action')
    expect(projected({ status: 'completed', tasks: { completed: 10, total: 12, waitingForRelease: 0 } }).reason).toBe(
      '2 Tasks reopened'
    )
  })

  test('shows a paused Mission paused, even with every Task done', () => {
    expect(projected({ status: 'paused', ...allDone })).toEqual({
      entity: 'mission',
      kind: 'paused',
      role: 'stopped',
      word: 'Paused',
      since: day(2),
      facts: { tasksDone: 12, tasksTotal: 12 }
    })
  })

  test('counts the Tasks of a planned Mission, when it has any', () => {
    expect(projected({ status: 'planned', ...allDone })).toEqual({
      entity: 'mission',
      kind: 'planned',
      role: 'stopped',
      word: 'Planned',
      reason: '12 Tasks',
      since: day(2),
      facts: { tasksDone: 12, tasksTotal: 12 }
    })
    expect(projected({ status: 'planned', tasks: { completed: 0, total: 1, waitingForRelease: 0 } }).reason).toBe(
      '1 Task'
    )
    expect(
      projected({ status: 'planned', tasks: { completed: 0, total: 0, waitingForRelease: 0 } })
    ).not.toHaveProperty('reason')
  })

  test('shows an active Mission with no Tasks as empty', () => {
    const none = {
      tasks: { completed: 0, total: 0, waitingForRelease: 0 },
      work: { kind: 'empty', since: day(1) }
    } as const

    expect(projected({ ...none, updates: [update('on_track', 4)] })).toEqual({
      entity: 'mission',
      kind: 'empty',
      role: 'stopped',
      word: 'No Tasks yet',
      since: day(2),
      facts: { tasksDone: 0, tasksTotal: 0 }
    })
    expect(projected({ ...none, work: { kind: 'empty', since: day(6) } }).since).toBe(day(6))
  })

  test('offers to complete an active Mission whose done-when holds, to a reader who may', () => {
    expect(projected({ ...allDone, updates: [update('off_track', 9)] })).toEqual({
      entity: 'mission',
      kind: 'ready-to-complete',
      role: 'success',
      word: 'Ready to complete',
      reason: 'All 12 Tasks done',
      since: day(5),
      action: { kind: 'complete', missionId: 'launch' },
      facts: { tasksDone: 12, tasksTotal: 12 }
    })
    expect(projected({ ...allDone, mayComplete: false })).not.toHaveProperty('action')
    expect(projected({ ...allDone, statusSince: day(7) }).since).toBe(day(7))
  })

  test.each([
    [0, 'Every Task closed'],
    [1, '1 Task done'],
    [2, 'All 2 Tasks done']
  ])('says what closed a ready Mission with %i completed Tasks', (completed, reason) => {
    expect(projected({ ...allDone, tasks: { completed, total: completed, waitingForRelease: 0 } }).reason).toBe(reason)
  })

  test.each([
    ['on_track', 'on-track', 'live', 'On track'],
    ['at_risk', 'at-risk', 'warning', 'At risk'],
    ['off_track', 'off-track', 'error', 'Off track']
  ] as const)('shows any other active Mission by its latest Update: %s', (health, kind, role, word) => {
    expect(projected({ updates: [update(health, 6), update('on_track', 1)] })).toMatchObject({
      kind,
      role,
      word,
      reason: '59 of 81 Tasks done',
      facts: { tasksDone: 59, tasksTotal: 81 }
    })
  })

  test('shows an active Mission nobody posted an Update on as No update, since it last had open work', () => {
    expect(projected()).toMatchObject({ kind: 'no-update', role: 'stopped', word: 'No update', since: day(3) })
    expect(projected({ work: { kind: 'open', since: null } }).since).toBeNull()
    expect(projected({ statusSince: null }).since).toBeNull()
  })

  test('counts the completed Tasks that wait for a Release', () => {
    expect(projected({ tasks: { completed: 59, total: 81, waitingForRelease: 3 } })).toMatchObject({
      reason: '59 of 81 Tasks done, 3 waiting for a Release',
      facts: { tasksDone: 59, tasksTotal: 81, waitingForRelease: 3 }
    })
  })

  test('counts no Task done where none counts toward progress', () => {
    expect(projected({ tasks: { completed: 0, total: 0, waitingForRelease: 0 } }).reason).toBe('Every Task closed')
  })
})

describe('since, of an active Mission with open work', () => {
  test('stays at the first of an unbroken run of Updates with one health', () => {
    expect(projected({ updates: [update('on_track', 5)] }).since).toBe(day(5))
    expect(projected({ updates: [update('on_track', 8), update('on_track', 5)] }).since).toBe(day(5))
  })

  test('moves to the Update that changed the health', () => {
    expect(projected({ updates: [update('at_risk', 8), update('on_track', 5)] }).since).toBe(day(8))
    expect(projected({ updates: [update('on_track', 9), update('at_risk', 8), update('on_track', 5)] }).since).toBe(
      day(9)
    )
  })

  test('is the resume of a Mission that was paused, later than its Update', () => {
    expect(projected({ statusSince: day(20), updates: [update('on_track', 5)] }).since).toBe(day(20))
  })

  test('is the moment its work opened again, later than its Update', () => {
    expect(projected({ work: { kind: 'open', since: day(12) }, updates: [update('on_track', 5)] }).since).toBe(day(12))
  })
})
