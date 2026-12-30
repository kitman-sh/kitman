import { describe, expect, test } from 'vitest'
import {
  lastClosing,
  MissionId,
  MissionStatus,
  missionWork,
  TaskId,
  workEntered,
  type EnteredWork,
  type MissionTask
} from '../domain'
import { missionStatus, type MissionFacts } from './mission-statuses'

const day = (date: number) => new Date(Date.UTC(2026, 9, date, 10))

const gateId = TaskId.make('gate')

const gate = { id: 'gate', stateCategory: 'completed' } as const

const done = { id: 'done', stateCategory: 'completed', delivery: 'released' } as const

const waiting = { id: 'waiting', stateCategory: 'completed', delivery: 'unreleased' } as const

const canceled = { id: 'canceled', stateCategory: 'canceled', delivery: 'unreleased' } as const

const duplicate = { id: 'duplicate', stateCategory: 'duplicate' } as const

const open = { id: 'open', stateCategory: 'started' } as const

type Shown = Partial<MissionFacts> & { readonly status?: MissionStatus; readonly gateTaskId?: TaskId }

const shown = ({ status = 'active', gateTaskId, ...facts }: Shown = {}) =>
  missionStatus(
    { id: MissionId.make('launch'), status, ...(gateTaskId === undefined ? undefined : { gateTaskId }) },
    { statusSince: day(1), recorded: undefined, tasks: [], updates: [], mayComplete: true, ...facts }
  )

const complete = { kind: 'complete', missionId: 'launch' }

describe('missionStatus', () => {
  test('is ready without a gate once every Task is closed, counting canceled and duplicate ones as closed', () => {
    expect(shown({ tasks: [done, canceled, duplicate] })).toMatchObject({
      kind: 'ready-to-complete',
      reason: '1 Task done',
      action: complete,
      facts: { tasksDone: 1, tasksTotal: 1 }
    })
    expect(shown({ tasks: [canceled, duplicate] })).toMatchObject({
      kind: 'ready-to-complete',
      reason: 'Every Task closed'
    })
  })

  test('waits without a gate for the full Release of a completed Task', () => {
    const status = shown({ tasks: [done, waiting] })

    expect(status).toMatchObject({
      kind: 'no-update',
      reason: '2 of 2 Tasks done, 1 waiting for a Release',
      facts: { waitingForRelease: 1 }
    })
    expect(status).not.toHaveProperty('action')
  })

  test('is ready with a completed gate once every other Task is closed', () => {
    expect(shown({ gateTaskId: gateId, tasks: [gate, done, duplicate] })).toMatchObject({
      kind: 'ready-to-complete',
      reason: 'All 2 Tasks done',
      action: complete
    })
  })

  test("waits with a completed gate for another Task's full Release, as completing it does", () => {
    const status = shown({ gateTaskId: gateId, tasks: [gate, waiting] })

    expect(status).toMatchObject({ kind: 'no-update', reason: '2 of 2 Tasks done, 1 waiting for a Release' })
    expect(status).not.toHaveProperty('action')
  })

  test('is not ready while its gate is canceled', () => {
    const status = shown({ gateTaskId: gateId, tasks: [{ ...gate, stateCategory: 'canceled' }, done] })

    expect(status).toMatchObject({ kind: 'no-update', reason: '1 of 1 Task done' })
    expect(status).not.toHaveProperty('action')
  })

  test('is empty while it holds no Task', () => {
    expect(shown()).toMatchObject({ kind: 'empty', word: 'No Tasks yet' })
  })

  test('keeps a planned, paused, canceled or completed Mission as it is, offering nothing, with every Task done', () => {
    expect(shown({ status: 'planned', tasks: [done, open] })).toMatchObject({ kind: 'planned', reason: '2 Tasks' })
    expect(shown({ status: 'completed', tasks: [done, open] })).toMatchObject({ reason: '1 Task reopened' })

    for (const status of ['planned', 'paused', 'canceled', 'completed'] as const) {
      const projected = shown({ status, tasks: [done] })

      expect(projected.kind).toBe(status)
      expect(projected).not.toHaveProperty('action')
    }
  })

  test('maps every status, and every state of an active Mission, to one rule', () => {
    const update = (health: 'on_track' | 'at_risk' | 'off_track') => ({
      tasks: [open],
      updates: [{ id: 'u1', health, postedAt: day(2) }]
    })

    const kinds = MissionStatus.literals.map(status => [status, shown({ status, tasks: [open] }).kind])

    expect(Object.fromEntries(kinds)).toEqual({
      planned: 'planned',
      active: 'no-update',
      paused: 'paused',
      completed: 'completed',
      canceled: 'canceled'
    })
    expect(
      [{}, { tasks: [done] }, update('on_track'), update('at_risk'), update('off_track')].map(
        facts => shown(facts).kind
      )
    ).toEqual(['empty', 'ready-to-complete', 'on-track', 'at-risk', 'off-track'])
  })
})

/** The work `tasks` leave, found at `at`. */
const worked = (recorded: EnteredWork, tasks: readonly MissionTask[], at: Date) =>
  workEntered(recorded, missionWork(undefined, tasks), at)

describe('since', () => {
  const wasOpen = { kind: 'open', since: day(2) } as const

  test('is the creation of the Release that holds the last change of an ungated Mission', () => {
    const closings = [
      { stateCategory: 'completed', categorySince: day(4) },
      { stateCategory: 'completed', categorySince: day(5), releasedAt: day(9) },
      { stateCategory: 'canceled', categorySince: day(3), releasedAt: day(20) }
    ] as const

    const recorded = worked(wasOpen, [done], lastClosing(closings) ?? day(30))

    expect(shown({ tasks: [done], recorded })).toMatchObject({
      kind: 'ready-to-complete',
      since: day(9).toISOString()
    })
  })

  test('is the closing of the last open Task when that came after every Release', () => {
    expect(
      lastClosing([
        { stateCategory: 'completed', categorySince: day(4), releasedAt: day(6) },
        { stateCategory: 'duplicate', categorySince: day(8) }
      ])
    ).toEqual(day(8))
  })

  test('is the reopening of a Task on a ready Mission, and stays there as another one opens', () => {
    const updates = [{ id: 'u1', health: 'on_track', postedAt: day(3) }] as const
    const reopened = worked({ kind: 'done', since: day(9) }, [done, open], day(12))
    const again = worked(reopened, [open, open], day(14))

    expect(shown({ tasks: [open], recorded: reopened, updates })).toMatchObject({
      kind: 'on-track',
      since: day(12).toISOString()
    })
    expect(again).toEqual(reopened)
  })

  test('is the resume of a paused Mission', () => {
    const updates = [{ id: 'u1', health: 'at_risk', postedAt: day(3) }] as const

    expect(shown({ statusSince: day(15), recorded: wasOpen, tasks: [open], updates })).toMatchObject({
      kind: 'at-risk',
      since: day(15).toISOString()
    })
  })

  test('is unknown while the work is not as last recorded, or was never recorded', () => {
    expect(shown({ tasks: [open], recorded: { kind: 'done', since: day(9) } }).since).toBeNull()
    expect(workEntered(undefined, 'done', day(9))).toEqual({ kind: 'done' })
  })
})
