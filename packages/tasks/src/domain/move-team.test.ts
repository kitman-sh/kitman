import { describe, expect, test } from 'vitest'
import * as Result from 'effect/Result'
import {
  ChangeTaskState,
  CreateTask,
  decideTask,
  defaultWorkflow,
  evolveTask,
  MissionId,
  LabelId,
  MilestoneId,
  MoveTaskToTeam,
  TaskId,
  TaskTypeId,
  Team,
  TeamId,
  TeamKey,
  TeamNotFound,
  UserId,
  WorkflowStateId,
  type StateCategory,
  Task,
  type TaskEvent
} from './index'

const ada = { type: 'human', id: 'ada' } as const

const bob = { type: 'human', id: 'bob' } as const

const at = new Date('2026-10-15T10:00:00.000Z')

const later = new Date('2026-10-15T11:00:00.000Z')

const teamOf = (
  id: string,
  key: string,
  workflow: Pick<Team, 'states' | 'defaultStateId' | 'triageEnabled' | 'milestoneMapping'>
) =>
  new Team({
    id: TeamId.make(id),
    workspaceId: 'ws-1',
    name: key,
    key: TeamKey.make(key),
    visibility: 'workspace',
    ...workflow,
    triageResponsibility: { memberIds: [], index: 0 },
    revision: 1
  })

const workflowOf = (prefix: string) =>
  defaultWorkflow(
    ['triage', 'backlog', 'todo', 'ready', 'progress', 'review', 'blocked', 'done', 'canceled', 'duplicate'].map(name =>
      WorkflowStateId.make(`${prefix}-${name}`)
    )
  )

const eng = teamOf('eng', 'ENG', workflowOf('eng'))

const ops = teamOf('ops', 'OPS', workflowOf('ops'))

const startless = (() => {
  const workflow = workflowOf('lean')

  return teamOf('lean', 'LEAN', {
    ...workflow,
    states: workflow.states.filter(state => state.category !== 'started'),
    milestoneMapping: {}
  })
})()

const untriaged = (() => {
  const workflow = workflowOf('calm')

  return teamOf('calm', 'CALM', {
    ...workflow,
    states: workflow.states.filter(state => state.category !== 'triage'),
    triageEnabled: false
  })
})()

const applied = (task: Task | undefined, events: readonly TaskEvent[]) => {
  const next = events.reduce(evolveTask, task)

  if (next === undefined) throw new Error('no Task')

  return next
}

/** ENG-7, made by Ada with everything a move keeps, then put in `stateId`. */
const engTask = (stateId: WorkflowStateId = WorkflowStateId.make('eng-backlog')) => {
  const made = applied(
    undefined,
    Result.getOrThrow(
      decideTask(
        undefined,
        new CreateTask({
          taskId: TaskId.make('task-1'),
          workspaceId: 'ws-1',
          teamId: eng.id,
          title: 'Ship it',
          typeId: TaskTypeId.make('type-feature'),
          priority: 'high',
          assigneeId: UserId.make('ada'),
          repoBindingId: 'repository-1',
          parentId: TaskId.make('parent-1'),
          labelIds: [LabelId.make('label-1')],
          origin: { kind: 'manual' },
          actor: ada,
          at
        }),
        {
          team: eng,
          teamMembers: new Set(['ada']),
          number: 7,
          workspaceMembers: new Set(['ada']),
          repositoryExists: true,
          workspaceLabels: new Set(['label-1']),
          workspaceTypes: new Set(['type-feature'])
        }
      )
    )
  )

  const { ...fields } = made

  const planned = new Task({
    ...fields,
    projectId: MissionId.make('project-1'),
    milestoneId: MilestoneId.make('milestone-1')
  })

  return applied(
    planned,
    Result.getOrThrow(
      decideTask(planned, new ChangeTaskState({ taskId: planned.id, workspaceId: 'ws-1', actor: ada, stateId, at }), {
        team: eng,
        number: 7
      })
    )
  )
}

const move = (
  task: Task,
  destination: Team,
  actor: typeof ada | typeof bob = ada,
  members: readonly string[] = ['ada']
) =>
  decideTask(
    task,
    new MoveTaskToTeam({ taskId: task.id, workspaceId: 'ws-1', actor, teamId: destination.id, at: later }),
    {
      team: eng,
      number: task.number,
      destination: { team: destination, members: new Set(members), number: 12 }
    }
  )

const firstOf = (team: Team, category: StateCategory) =>
  team.states.filter(state => state.category === category).toSorted((left, right) => left.position - right.position)[0]
    ?.id

describe('moving a Task to another Team', () => {
  test.each<[StateCategory, string]>([
    ['triage', 'eng-triage'],
    ['backlog', 'eng-backlog'],
    ['unstarted', 'eng-ready'],
    ['started', 'eng-review'],
    ['completed', 'eng-done'],
    ['canceled', 'eng-canceled'],
    ['duplicate', 'eng-duplicate']
  ])('puts a %s Task in the destination’s first state of that category', (category, from) => {
    const [event] = Result.getOrThrow(move(engTask(WorkflowStateId.make(from)), ops))

    expect(event?.task).toMatchObject({ stateId: firstOf(ops, category), stateCategory: category })
  })

  test('puts a Task whose category the destination lacks in its default state', () => {
    const [event] = Result.getOrThrow(move(engTask(WorkflowStateId.make('eng-progress')), startless))

    expect(event?.task).toMatchObject({ stateId: startless.defaultStateId, stateCategory: 'backlog' })
  })

  test('diverts an open Task a non-member moves to the destination’s Triage', () => {
    const [event] = Result.getOrThrow(move(engTask(WorkflowStateId.make('eng-progress')), ops, bob))

    expect(event?.task).toMatchObject({
      stateId: WorkflowStateId.make('ops-triage'),
      stateCategory: 'triage',
      triageReason: 'non_member'
    })
  })

  test('does not divert a finished Task, a member’s move, or a move into a Team without Triage', () => {
    const states = [
      move(engTask(WorkflowStateId.make('eng-done')), ops, bob),
      move(engTask(WorkflowStateId.make('eng-progress')), ops, bob, ['bob']),
      move(engTask(WorkflowStateId.make('eng-progress')), untriaged, bob)
    ].map(decided => Result.getOrThrow(decided)[0]?.task.stateCategory)

    expect(states).toEqual(['completed', 'started', 'started'])
  })

  test('gives the Task the next number and key in the destination, keeping everything else', () => {
    const task = engTask()
    const events = Result.getOrThrow(move(task, ops))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      _tag: 'TaskMovedTeam',
      fromTeamId: eng.id,
      fromKey: 'ENG-7',
      fromStateId: WorkflowStateId.make('eng-backlog'),
      fromCategory: 'backlog',
      toStateId: WorkflowStateId.make('ops-backlog'),
      task: {
        teamId: ops.id,
        number: 12,
        key: 'OPS-12',
        title: 'Ship it',
        typeId: TaskTypeId.make('type-feature'),
        priority: 'high',
        assigneeId: UserId.make('ada'),
        repoBindingId: 'repository-1',
        parentId: TaskId.make('parent-1'),
        labelIds: [LabelId.make('label-1')],
        projectId: MissionId.make('project-1'),
        milestoneId: MilestoneId.make('milestone-1'),
        creator: ada,
        revision: task.revision + 1,
        updatedAt: later
      }
    })
  })

  test('marks when a Task left Triage for a destination without it', () => {
    const [event] = Result.getOrThrow(move(engTask(WorkflowStateId.make('eng-triage')), untriaged))

    expect(event?.task).toMatchObject({ stateCategory: 'backlog', triagedAt: later })
  })

  test('keeps when the Task entered its category, unless the destination puts it in another', () => {
    const task = engTask(WorkflowStateId.make('eng-progress'))
    const [kept] = Result.getOrThrow(move(task, ops))
    const [diverted] = Result.getOrThrow(move(task, ops, bob))

    expect(kept?.task.categorySince).toEqual(task.categorySince)
    expect(diverted?.task.categorySince).toEqual(later)
  })

  test('changes nothing when the Task is already in the Team, and refuses a Team it was not given', () => {
    const task = engTask()

    expect(Result.getOrThrow(move(task, eng))).toEqual([])
    expect(
      decideTask(task, new MoveTaskToTeam({ taskId: task.id, workspaceId: 'ws-1', actor: ada, teamId: ops.id, at }), {
        team: eng,
        number: 7
      })
    ).toEqual(Result.fail(new TeamNotFound({ teamId: 'ops' })))
  })
})
