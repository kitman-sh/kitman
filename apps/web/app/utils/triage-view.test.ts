import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { describe, expect, test } from 'vitest'
import { focusAfterLeaving } from './inbox-view'
import {
  acceptStates,
  onDutyFor,
  triageCommandFor,
  triageSelection,
  triageShortcuts,
  triageUndoOf,
  whyHere
} from './triage-view'

const state = (id: string, category: TeamTask['state']['category'], position = 0) => ({
  id,
  name: id,
  category,
  position,
  color: '#000',
  agentPickup: false
})

const task = (overrides: Partial<TeamTask> = {}): TeamTask => ({
  id: 'task-1',
  key: 'ENG-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'ENG', name: 'Engineering' },
  number: 1,
  title: 'Help us',
  acceptanceCriteria: [],
  type: { id: 'type-feature', name: 'Feature', color: '#000' },
  state: state('triage', 'triage'),
  projectedStatus: shownTaskStatus(state('triage', 'triage')),
  priority: 'none',
  creator: { type: 'human', id: 'bob' },
  origin: { kind: 'manual' },
  labels: [],
  sortKey: '0000000001',
  createdAt: '2026-10-15T08:00:00.000Z',
  updatedAt: '2026-10-15T08:00:00.000Z',
  revision: 1,
  ...overrides
})

describe('Triage keyboard', () => {
  test.each([
    ['1', 'accept'],
    ['2', 'decline'],
    ['3', 'duplicate'],
    ['h', 'snooze'],
    ['m', 'move'],
    ['j', 'next'],
    ['k', 'previous'],
    ['z', 'undo'],
    ['?', 'help']
  ] as const)('%s does %s', (key, command) => {
    expect(triageCommandFor(key)).toBe(command)
  })

  test('other keys do nothing', () => {
    expect(triageCommandFor('e')).toBeUndefined()
  })

  test('every action’s shortcut names the visible control that does the same', () => {
    for (const shortcut of triageShortcuts) expect(shortcut.control.length).toBeGreaterThan(0)

    expect(triageShortcuts.map(shortcut => shortcut.label)).toEqual(['J', 'K', '1', '2', '3', 'H', 'M', 'Z', '?'])
  })
})

describe('Moving through the queue', () => {
  test('focus moves to the next Task once one leaves, else to the one before', () => {
    expect(focusAfterLeaving(['ENG-1', 'ENG-2', 'ENG-3'], 'ENG-1')).toBe('ENG-2')
    expect(focusAfterLeaving(['ENG-1', 'ENG-2', 'ENG-3'], 'ENG-3')).toBe('ENG-2')
    expect(focusAfterLeaving(['ENG-1'], 'ENG-1')).toBeUndefined()
  })
})

describe('the list and its open Task', () => {
  const listed = ['ENG-1', 'ENG-2', 'ENG-3']

  test('once the open Task is accepted, declined, a duplicate or snoozed and leaves the list, the next one opens', () => {
    expect(triageSelection({ before: listed, now: ['ENG-1', 'ENG-3'], open: 'ENG-2', wide: true })).toBe('ENG-3')
  })

  test('the one before opens when the last Task leaves', () => {
    expect(triageSelection({ before: listed, now: ['ENG-1', 'ENG-2'], open: 'ENG-3', wide: true })).toBe('ENG-2')
  })

  test('the next one still listed opens when others left with it', () => {
    expect(triageSelection({ before: listed, now: ['ENG-3'], open: 'ENG-1', wide: false })).toBe('ENG-3')
  })

  test('the pane closes on the empty state once the last Task leaves', () => {
    expect(triageSelection({ before: ['ENG-1'], now: [], open: 'ENG-1', wide: true })).toBeUndefined()
  })

  test('a snoozed Task shown with Show snoozed stays open', () => {
    expect(triageSelection({ before: listed, now: listed, open: 'ENG-2', wide: true })).toBe('ENG-2')
  })

  test('the oldest Task opens on a wide screen, and none on a narrow one', () => {
    expect(triageSelection({ before: [], now: listed, open: undefined, wide: true })).toBe('ENG-1')
    expect(triageSelection({ before: [], now: listed, open: undefined, wide: false })).toBeUndefined()
  })
})

describe('Triage actions', () => {
  test('accept offers the Team’s default state first, and never Triage, canceled or duplicate', () => {
    const states = [
      state('triage', 'triage'),
      state('todo', 'unstarted', 2),
      state('backlog', 'backlog', 1),
      state('canceled', 'canceled', 3),
      state('duplicate', 'duplicate', 4)
    ]

    expect(acceptStates(states, 'backlog').map(found => found.id)).toEqual(['backlog', 'todo'])
  })

  test('accept and decline are undone by returning to Triage, a snooze by unsnoozing, a duplicate not at all', () => {
    const before = task()

    expect(triageUndoOf(before, { kind: 'accept' })).toEqual({ kind: 'restore', state: before.state })
    expect(triageUndoOf(before, { kind: 'decline', reason: 'No' })).toEqual({ kind: 'restore', state: before.state })
    expect(triageUndoOf(before, { kind: 'snooze', until: '2026-10-16T09:00:00.000Z' })).toEqual({ kind: 'unsnooze' })
    expect(triageUndoOf(before, { kind: 'duplicate', canonicalTaskId: 'task-2' })).toBeUndefined()
  })

  test('says why a Task is in Triage', () => {
    expect(whyHere(task({ triageReason: 'non_member' }))).toBe('Made by someone outside the Team')
    expect(whyHere(task({ triageReason: 'event' }))).toBe('Made by an Event')
    expect(whyHere(task({ triageReason: 'unattended_run' }))).toBe('Made by a Run no one launched')
    expect(whyHere(task({ triageReason: 'from_triage' }))).toBe('Made in Triage')
    expect(whyHere(task())).toBe('Moved into Triage')
  })

  test('names the Triage Rules that applied', () => {
    expect(whyHere({ ...task({ triageReason: 'non_member' }), appliedRules: ['Security'] })).toBe(
      'Made by someone outside the Team; Triage Rule “Security” applied'
    )
    expect(whyHere({ ...task(), appliedRules: ['Security', 'Urgent'] })).toBe(
      'Moved into Triage; Triage Rules “Security” and “Urgent” applied'
    )
  })

  test('says who is on triage duty for the Task’s Team', () => {
    const onDuty = [{ teamId: 'team-2', userId: 'bob' }]
    const name = (userId: string) => (userId === 'bob' ? 'Bob' : undefined)

    expect(onDutyFor({ ...task(), team: { ...task().team, id: 'team-2' } }, onDuty, name)).toBe('Bob')
    expect(onDutyFor(task(), onDuty, name)).toBe(undefined)
  })
})
