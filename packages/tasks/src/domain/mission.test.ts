import { describe, expect, test } from 'vitest'
import {
  visionRollup,
  missionHealth,
  missionProgress,
  gateReady,
  missionDone,
  MilestoneId,
  MissionId,
  MissionUpdate,
  MissionUpdateId,
  UserId,
  type MissionHealth,
  type StateCategory
} from './index'

const planned = (teamId: string, stateCategory: StateCategory, milestoneId?: string) => ({
  teamId,
  stateCategory,
  ...(milestoneId === undefined ? undefined : { milestoneId: MilestoneId.make(milestoneId) })
})

const alpha = MilestoneId.make('alpha')

const beta = MilestoneId.make('beta')

describe('Project progress', () => {
  test('is completed Tasks over all Tasks, leaving out canceled and duplicate ones', () => {
    const progress = missionProgress(
      [alpha],
      [
        planned('eng', 'completed', 'alpha'),
        planned('eng', 'started', 'alpha'),
        planned('eng', 'triage'),
        planned('eng', 'canceled', 'alpha'),
        planned('eng', 'duplicate')
      ]
    )

    expect(progress.overall).toEqual({ completed: 1, total: 3 })
    expect(progress.milestones).toEqual([{ milestoneId: alpha, completed: 1, total: 2 }])
  })

  test('reports every Milestone in order, an empty one as none of none', () => {
    expect(missionProgress([alpha, beta], [planned('eng', 'completed', 'beta')]).milestones).toEqual([
      { milestoneId: alpha, completed: 0, total: 0 },
      { milestoneId: beta, completed: 1, total: 1 }
    ])
    expect(missionProgress([], []).overall).toEqual({ completed: 0, total: 0 })
  })

  test('splits by Team, leaving out a Team whose Tasks are all canceled', () => {
    const progress = missionProgress(
      [alpha],
      [
        planned('eng', 'completed', 'alpha'),
        planned('eng', 'unstarted'),
        planned('design', 'completed'),
        planned('ops', 'canceled')
      ]
    )

    expect(progress.teams).toEqual([
      { teamId: 'design', completed: 1, total: 1 },
      { teamId: 'eng', completed: 1, total: 2 }
    ])
  })
})

const posted = (id: string, health: MissionHealth, at: string, projectId = 'launch') =>
  new MissionUpdate({
    id: MissionUpdateId.make(id),
    projectId: MissionId.make(projectId),
    authorId: UserId.make('ada'),
    drafter: { kind: 'person', userId: UserId.make('ada') },
    health,
    note: `${health} at ${at}`,
    postedAt: new Date(at)
  })

describe('Project health', () => {
  test('is No update while the Project has no Update', () => {
    expect(missionHealth([])).toBeUndefined()
  })

  test("is the latest Update's health, whatever order the Updates come in", () => {
    const monday = posted('u1', 'off_track', '2026-10-19T09:00:00Z')
    const friday = posted('u2', 'on_track', '2026-10-23T16:00:00Z')

    expect(missionHealth([monday, friday])).toBe('on_track')
    expect(missionHealth([friday, monday])).toBe('on_track')
  })

  test('breaks a tie in posting time by the later id', () => {
    const at = '2026-10-23T16:00:00Z'

    expect(missionHealth([posted('u2', 'at_risk', at), posted('u1', 'on_track', at)])).toBe('at_risk')
  })

  test("counts a Vision's Projects by their latest Updates", () => {
    const launch = [posted('u1', 'on_track', '2026-10-01T09:00:00Z'), posted('u3', 'off_track', '2026-10-20T09:00:00Z')]
    const billing = [posted('u2', 'at_risk', '2026-10-10T09:00:00Z', 'billing')]
    const progress = { completed: 0, total: 1 }

    expect(
      visionRollup([
        { progress, health: missionHealth(launch) },
        { progress, health: missionHealth(billing) },
        { progress, health: missionHealth([]) }
      ]).health
    ).toEqual({ off_track: 1, at_risk: 1, on_track: 0, no_update: 1 })
  })
})

describe('Mission done-when', () => {
  const gate = { id: 'gate', stateCategory: 'completed' as const }

  test('holds when the gate is completed and every other Task is closed by its delivery status', () => {
    expect(
      missionDone('gate', [
        gate,
        { id: 'released', stateCategory: 'completed', delivery: 'released' },
        { id: 'nothing-merged', stateCategory: 'completed' },
        { id: 'dropped', stateCategory: 'canceled', delivery: 'unreleased' },
        { id: 'same', stateCategory: 'duplicate' }
      ])
    ).toEqual({ done: true, gate, notClosed: [] })
  })

  test('is held open by a completed Task that is unreleased, unknown or reverted, and by any open Task', () => {
    expect(
      missionDone('gate', [
        gate,
        { id: 'a', stateCategory: 'completed', delivery: 'unreleased' },
        { id: 'b', stateCategory: 'completed', delivery: 'unknown' },
        { id: 'c', stateCategory: 'completed', delivery: 'reverted' },
        { id: 'd', stateCategory: 'started' }
      ])
    ).toMatchObject({ done: false, gate, notClosed: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }] })
  })

  test('is held open by a gate that is not completed, whatever its delivery', () => {
    const started = { id: 'gate', stateCategory: 'started', delivery: 'released' } as const

    expect(missionDone('gate', [started])).toEqual({ done: false, gate: started, notClosed: [] })
  })

  test('never holds without a gate Task in the Mission', () => {
    expect(missionDone(undefined, [{ id: 'a', stateCategory: 'completed' }]).done).toBe(false)
    expect(missionDone('gone', [{ id: 'a', stateCategory: 'completed' }])).toEqual({
      done: false,
      gate: undefined,
      notClosed: []
    })
  })
})

describe('gateReady', () => {
  test('waits for every other Task to be closed by delivery status, never for the gate itself', () => {
    const gate = { id: 'gate', stateCategory: 'backlog' } as const
    const prereleased = { id: 'a', stateCategory: 'completed', delivery: 'unreleased' } as const

    expect(gateReady('gate', [gate, prereleased])).toEqual({ ready: false, notClosed: [prereleased] })
    expect(gateReady('gate', [gate, { ...prereleased, delivery: 'released' }])).toEqual({ ready: true, notClosed: [] })
  })
})
