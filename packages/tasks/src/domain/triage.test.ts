import * as Result from 'effect/Result'
import { describe, expect, test } from 'vitest'
import {
  AcceptTask,
  AddTaskLabels,
  AssignTask,
  ChangeTaskState,
  CreateTask,
  DeclineTask,
  decide,
  decideTask,
  defaultWorkflow,
  EditTask,
  evolve,
  evolveTask,
  isSnoozed,
  LabelId,
  SetTriageEnabled,
  SnoozeTask,
  Team,
  TeamId,
  TeamKey,
  TaskId,
  TaskTypeId,
  TriageRefused,
  triageReason,
  UnsnoozeTask,
  UserId,
  WorkflowStateId,
  type Task,
  type TaskEvent
} from './index'

const member = { type: 'human', id: 'member' } as const

const outsider = { type: 'human', id: 'outsider' } as const

const at = new Date('2026-10-15T10:00:00.000Z')

const stateIds = [
  'triage',
  'backlog',
  'todo',
  'ready',
  'progress',
  'review',
  'blocked',
  'done',
  'canceled',
  'duplicate'
].map(id => WorkflowStateId.make(id))

const teamFields = {
  id: TeamId.make('team-1'),
  workspaceId: 'ws-1',
  name: 'Engineering',
  key: TeamKey.make('ENG'),
  visibility: 'workspace' as const,
  ...defaultWorkflow(stateIds),
  triageResponsibility: { memberIds: [], index: 0 },
  revision: 1
}

const team = new Team(teamFields)

const withoutTriage = Result.getOrThrow(
  Result.flatMap(
    decide(team, new SetTriageEnabled({ teamId: team.id, workspaceId: 'ws-1', enabled: false, actor: member, at }), {
      takenKeys: new Set(),
      stateIds: [],
      members: new Set(),
      workspaceMembers: new Set()
    }),
    events => {
      const changed = events.reduce(evolve, team)

      return changed === undefined ? Result.fail('no Team') : Result.succeed(changed)
    }
  )
)

const members = new Set(['member'])

const manual = { kind: 'manual' } as const

describe('Triage routing', () => {
  test('a member’s own Task goes where it was asked', () => {
    expect(triageReason(team, { origin: manual, person: 'member', members })).toBeUndefined()
  })

  test('a Task from someone outside the Team goes to Triage', () => {
    expect(triageReason(team, { origin: manual, person: 'outsider', members })).toBe('non_member')
  })

  test('a Task an Event made goes to Triage', () => {
    expect(triageReason(team, { origin: { kind: 'event', eventId: 'e1' }, members })).toBe('event')
  })

  test('a Task from a Run nobody launched goes to Triage', () => {
    expect(triageReason(team, { origin: { kind: 'plan_ticket', runId: 'r1', ticketKey: 'T1' }, members })).toBe(
      'unattended_run'
    )
  })

  test('a Run’s follow-up Task goes where it was asked, whoever launched the Run or nobody', () => {
    const origin = { kind: 'follow_up', runId: 'r1', sourceTaskId: 't1', followUpKind: 'show', digest: 'd' } as const

    expect(triageReason(team, { origin, members })).toBeUndefined()
    expect(triageReason(team, { origin, person: 'outsider', members })).toBeUndefined()
  })

  test('a Task from a Run a member launched goes where it was asked', () => {
    expect(
      triageReason(team, { origin: { kind: 'plan_ticket', runId: 'r1', ticketKey: 'T1' }, person: 'member', members })
    ).toBeUndefined()
  })

  test('a Task made from the Triage view goes to Triage', () => {
    expect(triageReason(team, { origin: manual, person: 'member', members, fromTriage: true })).toBe('from_triage')
  })

  test.each([
    { origin: manual, person: 'outsider', members },
    { origin: { kind: 'event', eventId: 'e1' } as const, members },
    { origin: { kind: 'launch', runId: 'r1' } as const, members },
    { origin: manual, person: 'member', members, fromTriage: true }
  ])('nothing goes to Triage when the Team has it off', intake => {
    expect(withoutTriage.triageEnabled).toBe(false)
    expect(triageReason(withoutTriage, intake)).toBeUndefined()
  })
})

const create = (fields: Partial<ConstructorParameters<typeof CreateTask>[0]> = {}) =>
  new CreateTask({
    taskId: TaskId.make('task-1'),
    workspaceId: 'ws-1',
    teamId: team.id,
    title: 'Help us',
    typeId: TaskTypeId.make('type-feature'),
    origin: manual,
    actor: outsider,
    at,
    ...fields
  })

const facts = {
  team,
  number: 1,
  teamMembers: members,
  workspaceTypes: new Set(['type-feature']),
  workspaceMembers: new Set(['member', 'outsider']),
  workspaceLabels: new Set(['label-1'])
}

const after = (task: Task | undefined, events: readonly TaskEvent[]) => {
  const next = events.reduce(evolveTask, task)

  if (next === undefined) throw new Error('no Task')

  return next
}

const decided = (task: Task | undefined, command: Parameters<typeof decideTask>[1], from = facts) =>
  Result.getOrThrow(decideTask(task, command, from))

const triaged = () => after(undefined, decided(undefined, create({ stateId: WorkflowStateId.make('todo') })))

const later = new Date('2026-10-16T09:00:00.000Z')

const change = { taskId: TaskId.make('task-1'), workspaceId: 'ws-1', actor: member, at }

describe('A Task in Triage', () => {
  test('lands in the triage state with why it is there, whatever state was asked for', () => {
    const task = triaged()

    expect(task.stateId).toBe('triage')
    expect(task.stateCategory).toBe('triage')
    expect(task.triageReason).toBe('non_member')
  })

  test('a member’s Task goes to the state asked for, with no reason', () => {
    const task = after(undefined, decided(undefined, create({ actor: member, stateId: WorkflowStateId.make('todo') })))

    expect(task.stateId).toBe('todo')
    expect(task.triageReason).toBeUndefined()
  })

  test('is accepted into the default state, or one chosen, and records when it was triaged', () => {
    const accepted = after(triaged(), decided(triaged(), new AcceptTask(change)))

    expect(accepted.stateId).toBe(team.defaultStateId)
    expect(accepted.triagedAt).toEqual(at)
    expect(
      after(triaged(), decided(triaged(), new AcceptTask({ ...change, stateId: WorkflowStateId.make('ready') })))
        .stateId
    ).toBe('ready')
  })

  test('is not accepted into Triage, and only a Triage Task is accepted, declined or snoozed', () => {
    expect(
      decideTask(triaged(), new AcceptTask({ ...change, stateId: WorkflowStateId.make('triage') }), facts)
    ).toEqual(Result.fail(new TriageRefused({ reason: 'A Task is accepted out of Triage' })))

    const accepted = after(triaged(), decided(triaged(), new AcceptTask(change)))

    for (const command of [
      new AcceptTask(change),
      new DeclineTask(change),
      new SnoozeTask({ ...change, until: later })
    ])
      expect(decideTask(accepted, command, facts)).toEqual(
        Result.fail(new TriageRefused({ reason: 'The Task is not in Triage' }))
      )
  })

  test('is declined into the first canceled state with the reason in its history', () => {
    const events = decided(triaged(), new DeclineTask({ ...change, reason: 'Not ours' }))

    expect(events).toMatchObject([{ _tag: 'TaskStateChanged', toStateId: 'canceled', reason: 'Not ours' }])
    expect(after(triaged(), events).triagedAt).toEqual(at)
  })

  test('cannot be declined when the Team has no canceled state', () => {
    const noCanceled = new Team({
      ...teamFields,
      states: teamFields.states.filter(state => state.category !== 'canceled')
    })

    expect(decideTask(triaged(), new DeclineTask(change), { ...facts, team: noCanceled })).toEqual(
      Result.fail(new TriageRefused({ reason: 'The Team has no canceled state to decline into' }))
    )
  })

  test('is snoozed until a time by someone, and unsnoozed', () => {
    const snoozed = after(triaged(), decided(triaged(), new SnoozeTask({ ...change, until: later })))

    expect(snoozed.snoozedUntil).toEqual(later)
    expect(snoozed.snoozedBy).toBe('member')
    expect(isSnoozed(snoozed, at)).toBe(true)

    const woken = decided(snoozed, new UnsnoozeTask(change))

    expect(woken).toMatchObject([{ _tag: 'TaskUnsnoozed' }])
    expect(after(snoozed, woken).snoozedUntil).toBeUndefined()
    expect(decided(after(snoozed, woken), new UnsnoozeTask(change))).toEqual([])
  })

  test('is snoozed only until a later time', () => {
    expect(decideTask(triaged(), new SnoozeTask({ ...change, until: at }), facts)).toEqual(
      Result.fail(new TriageRefused({ reason: 'A snooze ends later than now' }))
    )
  })

  test('shows again once its snooze has passed', () => {
    const snoozed = after(triaged(), decided(triaged(), new SnoozeTask({ ...change, until: later })))

    expect(isSnoozed(snoozed, later)).toBe(false)
  })

  test.each([
    ['an edit', new EditTask({ ...change, title: 'Help us, please' })],
    ['a Label', new AddTaskLabels({ ...change, labelIds: [LabelId.make('label-1')] })],
    ['an assignee', new AssignTask({ ...change, assigneeId: UserId.make('member') })]
  ])('wakes from its snooze on %s', (_, command) => {
    const snoozed = after(triaged(), decided(triaged(), new SnoozeTask({ ...change, until: later })))
    const events = decided(snoozed, command)

    expect(events.at(-1)?._tag).toBe('TaskUnsnoozed')
    expect(after(snoozed, events).snoozedUntil).toBeUndefined()
    expect(after(snoozed, events).revision).toBe(snoozed.revision + 1)
  })

  test('leaving Triage ends its snooze', () => {
    const snoozed = after(triaged(), decided(triaged(), new SnoozeTask({ ...change, until: later })))

    const moved = after(
      snoozed,
      decided(snoozed, new ChangeTaskState({ ...change, stateId: WorkflowStateId.make('todo') }))
    )

    expect(moved.snoozedUntil).toBeUndefined()
    expect(moved.triagedAt).toEqual(at)
  })
})

describe('Turning Triage off and on', () => {
  const triageChange = (enabled: boolean, state = team) =>
    decide(state, new SetTriageEnabled({ teamId: team.id, workspaceId: 'ws-1', enabled, actor: member, at }), {
      takenKeys: new Set(),
      stateIds: [WorkflowStateId.make('new-triage')],
      members: new Set(),
      workspaceMembers: new Set()
    })

  test('off moves Triage’s Tasks to the default state and removes the triage state', () => {
    expect(Result.getOrThrow(triageChange(false))).toMatchObject([
      { _tag: 'WorkflowStateDeleted', stateId: 'triage', replacementStateId: team.defaultStateId }
    ])
    expect(withoutTriage.states.some(state => state.category === 'triage')).toBe(false)
  })

  test('on adds a triage state first in the workflow', () => {
    const enabled = Result.getOrThrow(
      Result.map(triageChange(true, withoutTriage), events => events.reduce(evolve, withoutTriage))
    )

    expect(enabled?.triageEnabled).toBe(true)
    expect(enabled?.states[0]).toMatchObject({ id: 'new-triage', category: 'triage', name: 'Triage' })
  })

  test('a repeat changes nothing', () => {
    expect(Result.getOrThrow(triageChange(true))).toEqual([])
    expect(Result.getOrThrow(triageChange(false, withoutTriage))).toEqual([])
  })
})
