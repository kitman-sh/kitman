import { describe, expect, test } from 'vitest'
import * as Option from 'effect/Option'
import * as Result from 'effect/Result'
import {
  AddTaskLabels,
  AssignTask,
  Label,
  LabelId,
  labelNameTaken,
  LabelNotFound,
  RemoveTaskLabels,
  ChangeTaskState,
  CreateTask,
  EditTask,
  MemberNotInWorkspace,
  RepositoryNotFound,
  ReorderTask,
  SetTaskPriority,
  SetTaskRepository,
  sortKeyBetween,
  TaskChanged,
  UnassignTask,
  UserId,
  decideTask,
  defaultWorkflow,
  evolveTask,
  formatTaskKey,
  Mission,
  MissionId,
  MissionNotFound,
  Milestone,
  MilestoneId,
  MilestoneNotInMission,
  PlanTask,
  ParentCycle,
  parseTaskKey,
  SetTaskParent,
  type Priority,
  priorityOrder,
  StateNotInTeam,
  Team,
  TeamId,
  TeamKey,
  TaskId,
  SetTaskType,
  TaskTypeId,
  TaskTypeNotFound,
  WorkflowStateId,
  type TaskEvent
} from './index'

const actor = { type: 'human', id: 'user-1' } as const

const at = new Date('2026-10-13T10:00:00.000Z')

const stateIds = ['s1', 's2', 's3', 'ready', 's4', 's5', 'blocked', 's6', 's7', 's8'].map(id =>
  WorkflowStateId.make(id)
)

const team = new Team({
  id: TeamId.make('team-1'),
  workspaceId: 'ws-1',
  name: 'Engineering',
  key: TeamKey.make('ENG'),
  visibility: 'workspace',
  ...defaultWorkflow(stateIds),
  triageResponsibility: { memberIds: [], index: 0 },
  revision: 1
})

const create = (fields: Partial<ConstructorParameters<typeof CreateTask>[0]> = {}) =>
  new CreateTask({
    taskId: TaskId.make('task-1'),
    workspaceId: 'ws-1',
    teamId: team.id,
    title: 'Ship it',
    typeId: TaskTypeId.make('type-feature'),
    origin: { kind: 'manual' },
    actor,
    at,
    ...fields
  })

const workspaceTypes = new Set(['type-feature', 'type-bug'])

const teamMembers = new Set(['user-1'])

const created = (events: readonly TaskEvent[]) => {
  const task = events.reduce(evolveTask, undefined)

  if (task === undefined) throw new Error('no Task was created')

  return task
}

describe('TaskKey', () => {
  test('parses a Team key and number', () => {
    expect(parseTaskKey('ENG-123')).toEqual(Option.some({ teamKey: 'ENG', number: 123 }))
  })

  test.each(['eng-1', 'ENG-0', 'ENG-01', 'ENG', 'E-1', 'ENG-1-2', ' ENG-1'])('refuses %s', key => {
    expect(parseTaskKey(key)).toEqual(Option.none())
  })

  test('formats a Team key and number', () => {
    expect(formatTaskKey(TeamKey.make('ENG'), 7)).toBe('ENG-7')
  })
})

describe('Priority', () => {
  test('sorts urgent first and none last', () => {
    const priorities: Priority[] = ['none', 'low', 'urgent', 'medium', 'high']

    expect(priorities.toSorted((left, right) => priorityOrder(left) - priorityOrder(right))).toEqual([
      'urgent',
      'high',
      'medium',
      'low',
      'none'
    ])
  })
})

describe('creating a Task', () => {
  test("lands in its Team's default state, numbered and keyed in the Team", () => {
    const events = Result.getOrThrow(decideTask(undefined, create(), { team, teamMembers, number: 42, workspaceTypes }))

    expect(events.map(event => event._tag)).toEqual(['TaskCreated'])
    expect(created(events)).toMatchObject({
      key: 'ENG-42',
      number: 42,
      teamId: 'team-1',
      stateId: 's2',
      stateCategory: 'backlog',
      priority: 'none',
      creator: actor,
      origin: { kind: 'manual' },
      revision: 1
    })
  })

  test('lands in the chosen state, and starts its clock when that state is started', () => {
    const task = created(
      Result.getOrThrow(
        decideTask(undefined, create({ stateId: WorkflowStateId.make('s4') }), {
          team,
          teamMembers,
          number: 1,
          workspaceTypes
        })
      )
    )

    expect(task).toMatchObject({
      stateId: 's4',
      stateCategory: 'started',
      startedAt: at
    })
  })

  test('carries the Workspace Labels it was made with, once each', () => {
    const bug = LabelId.make('label-bug')

    expect(created(Result.getOrThrow(decideTask(undefined, create({ labelIds: [bug, bug] }), facts))).labelIds).toEqual(
      [bug]
    )
    expect(decideTask(undefined, create({ labelIds: [LabelId.make('elsewhere')] }), facts)).toEqual(
      Result.fail(new LabelNotFound({ labelId: 'elsewhere' }))
    )
  })

  test('has a Task Type of the Workspace', () => {
    expect(created(Result.getOrThrow(decideTask(undefined, create(), facts))).typeId).toBe('type-feature')
    expect(decideTask(undefined, create({ typeId: TaskTypeId.make('elsewhere') }), facts)).toEqual(
      Result.fail(new TaskTypeNotFound({ typeId: 'elsewhere' }))
    )
  })

  test("refuses a state of another Team's workflow", () => {
    expect(
      decideTask(undefined, create({ stateId: WorkflowStateId.make('elsewhere') }), { team, number: 1, workspaceTypes })
    ).toEqual(Result.fail(new StateNotInTeam({ stateId: 'elsewhere', teamId: 'team-1' })))
  })
})

const later = new Date('2026-10-13T11:00:00.000Z')

const facts = {
  team,
  teamMembers,
  number: 0,
  workspaceMembers: new Set(['user-1', 'user-2']),
  repositoryExists: true,
  workspaceLabels: new Set(['label-bug', 'label-ux']),
  workspaceTypes
}

const existing = (fields: Partial<ConstructorParameters<typeof CreateTask>[0]> = {}) =>
  created(Result.getOrThrow(decideTask(undefined, create(fields), { ...facts, number: 7 })))

const change = {
  taskId: TaskId.make('task-1'),
  workspaceId: 'ws-1',
  actor,
  at: later
}

describe('changing a Task', () => {
  test('edits its title and Acceptance Criteria, recording only what changed', () => {
    const task = existing()

    const [event] = Result.getOrThrow(
      decideTask(
        task,
        new EditTask({
          ...change,
          title: 'Ship it now',
          acceptanceCriteria: ['It ships'],
          expectedRevision: 1
        }),
        facts
      )
    )

    expect(event).toMatchObject({
      _tag: 'TaskEdited',
      title: 'Ship it now',
      acceptanceCriteria: ['It ships'],
      task: {
        title: 'Ship it now',
        acceptanceCriteria: ['It ships'],
        revision: 2,
        updatedAt: later
      }
    })
    expect(event).not.toHaveProperty('description')
  })

  test('edits the description at the revision it was read at, and refuses a stale one', () => {
    const task = existing()

    expect(
      Result.getOrThrow(
        decideTask(task, new EditTask({ ...change, description: 'Mine', expectedRevision: 1 }), facts)
      ).map(event => event.task.description)
    ).toEqual(['Mine'])
    expect(decideTask(task, new EditTask({ ...change, description: 'Theirs', expectedRevision: 0 }), facts)).toEqual(
      Result.fail(new TaskChanged({ taskId: 'task-1', revision: 1 }))
    )
  })

  test('edits Acceptance Criteria only at the revision they were read at, and refuses any edit naming a stale one', () => {
    const task = existing()

    expect(
      decideTask(task, new EditTask({ ...change, acceptanceCriteria: ['Mine'], expectedRevision: 0 }), facts)
    ).toEqual(Result.fail(new TaskChanged({ taskId: 'task-1', revision: 1 })))
    expect(
      Result.getOrThrow(
        decideTask(task, new EditTask({ ...change, acceptanceCriteria: ['Mine'], expectedRevision: 1 }), facts)
      ).map(event => event.task.acceptanceCriteria)
    ).toEqual([['Mine']])
    expect(decideTask(task, new EditTask({ ...change, acceptanceCriteria: ['Mine'] }), facts)).toEqual(
      Result.fail(new TaskChanged({ taskId: 'task-1', revision: 1 }))
    )
    expect(decideTask(task, new EditTask({ ...change, title: 'Theirs', expectedRevision: 0 }), facts)).toEqual(
      Result.fail(new TaskChanged({ taskId: 'task-1', revision: 1 }))
    )
  })

  test('removes the one empty Acceptance Criterion a Task has', () => {
    const [event] = Result.getOrThrow(
      decideTask(
        existing({ acceptanceCriteria: [''] }),
        new EditTask({ ...change, acceptanceCriteria: [], expectedRevision: 1 }),
        facts
      )
    )

    expect(event).toMatchObject({ _tag: 'TaskEdited', acceptanceCriteria: [], task: { acceptanceCriteria: [] } })
  })

  test('changes nothing when an edit repeats what is there', () => {
    expect(Result.getOrThrow(decideTask(existing(), new EditTask({ ...change, title: 'Ship it' }), facts))).toEqual([])
  })

  test('moves through states, keeping when work first started, finished or was dropped', () => {
    const move = (task: ReturnType<typeof existing>, state: string, when: Date) =>
      created(
        Result.getOrThrow(
          decideTask(
            task,
            new ChangeTaskState({
              ...change,
              at: when,
              stateId: WorkflowStateId.make(state)
            }),
            facts
          )
        )
      )

    const started = move(existing(), 's4', later)
    const restarted = move(move(started, 's3', later), 's4', new Date('2026-10-14T00:00:00.000Z'))
    const done = move(restarted, 's6', new Date('2026-10-15T00:00:00.000Z'))
    const reopened = move(done, 's4', new Date('2026-10-16T00:00:00.000Z'))
    const duplicate = move(reopened, 's8', new Date('2026-10-17T00:00:00.000Z'))

    expect(restarted).toMatchObject({
      stateCategory: 'started',
      startedAt: later
    })
    expect(done).toMatchObject({
      stateCategory: 'completed',
      completedAt: new Date('2026-10-15T00:00:00.000Z')
    })
    expect(reopened.completedAt).toBeUndefined()
    expect(duplicate).toMatchObject({
      stateCategory: 'duplicate',
      canceledAt: new Date('2026-10-17T00:00:00.000Z')
    })
  })

  test('keeps when it entered its category while it moves within it, and takes the time of a move out of it', () => {
    const movedAt = (task: ReturnType<typeof existing>, state: string, when: Date) =>
      created(
        Result.getOrThrow(
          decideTask(task, new ChangeTaskState({ ...change, at: when, stateId: WorkflowStateId.make(state) }), facts)
        )
      )

    const day = (date: number) => new Date(Date.UTC(2026, 9, date))
    const started = movedAt(existing(), 's4', day(14))
    const reviewed = movedAt(started, 's5', day(15))

    expect(existing().categorySince).toEqual(at)
    expect(started.categorySince).toEqual(day(14))
    expect(reviewed).toMatchObject({ stateId: 's5', categorySince: day(14) })
    expect(movedAt(reviewed, 's6', day(16)).categorySince).toEqual(day(16))
  })

  test("refuses a state outside the Task's Team", () => {
    expect(
      decideTask(
        existing(),
        new ChangeTaskState({
          ...change,
          stateId: WorkflowStateId.make('elsewhere')
        }),
        facts
      )
    ).toEqual(Result.fail(new StateNotInTeam({ stateId: 'elsewhere', teamId: 'team-1' })))
  })

  test('records the state, Priority, assignee and Repository it changed from', () => {
    const decided = (
      command: Parameters<typeof decideTask>[1],
      task = existing({ assigneeId: UserId.make('user-1') })
    ) => Result.getOrThrow(decideTask(task, command, facts))[0]

    expect(decided(new ChangeTaskState({ ...change, stateId: WorkflowStateId.make('s3') }))).toMatchObject({
      _tag: 'TaskStateChanged',
      fromStateId: 's2',
      toStateId: 's3'
    })
    expect(decided(new SetTaskPriority({ ...change, priority: 'urgent' }))).toMatchObject({
      _tag: 'TaskPrioritySet',
      from: 'none',
      to: 'urgent'
    })
    expect(decided(new AssignTask({ ...change, assigneeId: UserId.make('user-2') }))).toMatchObject({
      _tag: 'TaskAssigned',
      assigneeId: 'user-2',
      previousAssigneeId: 'user-1'
    })
    expect(decided(new UnassignTask(change))).toMatchObject({
      _tag: 'TaskUnassigned',
      previousAssigneeId: 'user-1'
    })
    expect(decided(new SetTaskRepository({ ...change, repoBindingId: 'repository-1' }))).toMatchObject({
      _tag: 'TaskRepositorySet',
      repoBindingId: 'repository-1',
      task: { repoBindingId: 'repository-1' }
    })
    expect(
      decided(new SetTaskRepository(change), existing({ repoBindingId: 'repository-1' }))?.task.repoBindingId
    ).toBeUndefined()
  })

  test('assigns only Workspace members, and sets only Repositories of the Workspace', () => {
    expect(decideTask(existing(), new AssignTask({ ...change, assigneeId: UserId.make('stranger') }), facts)).toEqual(
      Result.fail(new MemberNotInWorkspace({ userId: 'stranger' }))
    )
    expect(
      decideTask(existing(), new SetTaskRepository({ ...change, repoBindingId: 'elsewhere' }), {
        ...facts,
        repositoryExists: false
      })
    ).toEqual(Result.fail(new RepositoryNotFound({ repoBindingId: 'elsewhere' })))
  })

  test('adds and removes Labels, recording which changed', () => {
    const [bug, ux] = [LabelId.make('label-bug'), LabelId.make('label-ux')]

    const [added] = Result.getOrThrow(
      decideTask(existing({ labelIds: [bug] }), new AddTaskLabels({ ...change, labelIds: [bug, ux] }), facts)
    )

    expect(added).toMatchObject({ _tag: 'TaskLabelsChanged', added: [ux], removed: [], task: { labelIds: [bug, ux] } })

    const [removed] = Result.getOrThrow(
      decideTask(added?.task, new RemoveTaskLabels({ ...change, labelIds: [bug, LabelId.make('unknown')] }), facts)
    )

    expect(removed).toMatchObject({ added: [], removed: [bug], task: { labelIds: [ux] } })
    expect(
      Result.getOrThrow(decideTask(removed?.task, new RemoveTaskLabels({ ...change, labelIds: [bug] }), facts))
    ).toEqual([])
  })

  test('adds only the Workspace’s Labels', () => {
    expect(
      decideTask(existing(), new AddTaskLabels({ ...change, labelIds: [LabelId.make('elsewhere')] }), {
        ...facts,
        workspaceLabels: new Set()
      })
    ).toEqual(Result.fail(new LabelNotFound({ labelId: 'elsewhere' })))
  })

  test('changes its Task Type to one of the Workspace, recording the one before', () => {
    const bug = TaskTypeId.make('type-bug')

    const [event] = Result.getOrThrow(decideTask(existing(), new SetTaskType({ ...change, typeId: bug }), facts))

    expect(event).toMatchObject({
      _tag: 'TaskTypeChanged',
      typeId: bug,
      previousTypeId: 'type-feature',
      task: { typeId: bug }
    })
    expect(Result.getOrThrow(decideTask(event?.task, new SetTaskType({ ...change, typeId: bug }), facts))).toEqual([])
    expect(decideTask(existing(), new SetTaskType({ ...change, typeId: TaskTypeId.make('elsewhere') }), facts)).toEqual(
      Result.fail(new TaskTypeNotFound({ typeId: 'elsewhere' }))
    )
  })

  test('reorders between its new neighbours in the Team', () => {
    const [event] = Result.getOrThrow(
      decideTask(existing(), new ReorderTask(change), {
        ...facts,
        after: '0000000001',
        before: '0000000002'
      })
    )

    const sortKey = event?.task.sortKey ?? ''

    expect(sortKey > '0000000001' && sortKey < '0000000002').toBe(true)
  })
})

describe('sort keys', () => {
  test.each([
    ['0000000001', '0000000002'],
    ['0000000001', '00000000011'],
    ['0000000009', '0000000010'],
    [undefined, '0000000001'],
    ['zz', undefined],
    ['0000000001V', '0000000001W']
  ])('puts a key strictly between %s and %s', (after, before) => {
    const key = sortKeyBetween(after, before)

    expect(after === undefined || key > after).toBe(true)
    expect(before === undefined || key < before).toBe(true)
    expect(key.endsWith('0')).toBe(false)
  })

  test('keeps finding room when reordering again and again towards the same neighbour', () => {
    let after = '0000000009'

    for (let step = 0; step < 50; step++) {
      const key = sortKeyBetween(after, '0000000010')

      expect(key > after && key < '0000000010').toBe(true)
      after = key
    }
  })
})

describe('Labels', () => {
  const label = (id: string, name: string) =>
    new Label({ id: LabelId.make(id), workspaceId: 'ws-1', name, color: '#5e6ad2' })

  test('a name is taken by another Label with it in any case, but not by the Label itself', () => {
    const labels = [label('bug', 'Bug')]

    expect(labelNameTaken(labels, 'bug')).toBe(true)
    expect(labelNameTaken(labels, 'BUG', LabelId.make('bug'))).toBe(false)
    expect(labelNameTaken(labels, 'Bugs')).toBe(false)
  })
})

describe('planning a Task', () => {
  const alpha = MilestoneId.make('alpha')

  const project = new Mission({
    id: MissionId.make('launch'),
    workspaceId: 'ws-1',
    name: 'Launch',
    status: 'active',
    milestones: [new Milestone({ id: alpha, name: 'Alpha', position: 0 })],
    visibility: 'workspace',
    memberIds: [],
    revision: 1
  })

  const plan = (fields: Partial<ConstructorParameters<typeof PlanTask>[0]> = {}) =>
    decideTask(existing(), new PlanTask({ ...change, ...fields }), { ...facts, project })

  test('puts the Task in a Project and one of its Milestones', () => {
    const [event] = Result.getOrThrow(plan({ projectId: project.id, milestoneId: alpha }))

    expect(event).toMatchObject({
      _tag: 'TaskPlanned',
      projectId: project.id,
      milestoneId: alpha,
      task: { projectId: project.id, milestoneId: alpha, revision: 2 }
    })
  })

  test('refuses a Milestone of another Project, or one without a Project', () => {
    const elsewhere = MilestoneId.make('elsewhere')

    expect(plan({ projectId: project.id, milestoneId: elsewhere })).toEqual(
      Result.fail(new MilestoneNotInMission({ milestoneId: elsewhere, projectId: project.id }))
    )
    expect(plan({ milestoneId: alpha })).toEqual(Result.fail(new MilestoneNotInMission({ milestoneId: alpha })))
  })

  test('refuses a Project the facts do not hold', () => {
    const other = MissionId.make('other')

    expect(plan({ projectId: other })).toEqual(Result.fail(new MissionNotFound({ projectId: other })))
  })

  test('clearing the Project clears the Milestone, recording what it was', () => {
    const task = created(
      Result.getOrThrow(
        decideTask(existing(), new PlanTask({ ...change, projectId: project.id, milestoneId: alpha }), {
          ...facts,
          project
        })
      )
    )

    const [event] = Result.getOrThrow(decideTask(task, new PlanTask(change), facts))

    expect(event).toMatchObject({
      _tag: 'TaskPlanned',
      previousProjectId: project.id,
      previousMilestoneId: alpha
    })
    expect(event?.task).not.toHaveProperty('projectId')
    expect(event?.task).not.toHaveProperty('milestoneId')
    expect(Result.getOrThrow(decideTask(existing(), new PlanTask(change), facts))).toEqual([])
  })
})

describe('setting a parent', () => {
  const parent = TaskId.make('parent')

  const setParent = (task: ReturnType<typeof existing>, parentId?: TaskId, parentOf = new Map<TaskId, TaskId>()) =>
    decideTask(task, new SetTaskParent({ ...change, ...(parentId === undefined ? undefined : { parentId }) }), {
      ...facts,
      parentOf
    })

  test('makes the Task a sub-task, and clearing it records the parent it had', () => {
    const [event] = Result.getOrThrow(setParent(existing(), parent))

    expect(event).toMatchObject({ _tag: 'TaskParentSet', parentId: parent, task: { parentId: parent, revision: 2 } })

    const [cleared] = Result.getOrThrow(setParent(created(event === undefined ? [] : [event]), undefined))

    expect(cleared).toMatchObject({ _tag: 'TaskParentSet', previousParentId: parent })
    expect(cleared?.task).not.toHaveProperty('parentId')
  })

  test('refuses a parent with the Task above it', () => {
    const task = existing()

    expect(setParent(task, parent, new Map([[parent, task.id]]))).toEqual(
      Result.fail(new ParentCycle({ taskId: task.id, parentId: parent }))
    )
  })
})

describe('task domain', () => {
  test('sets domain on create, updates it on edit, and clears it with null', () => {
    const [createdEvent] = Result.getOrThrow(decideTask(undefined, create({ domain: 'frontend' }), facts))
    const task = created(createdEvent === undefined ? [] : [createdEvent])

    expect(task.domain).toBe('frontend')

    // No-op when setting same domain
    expect(Result.getOrThrow(decideTask(task, new EditTask({ ...change, domain: 'frontend' }), facts))).toEqual([])

    // Update domain
    const [updatedEvent] = Result.getOrThrow(decideTask(task, new EditTask({ ...change, domain: 'backend' }), facts))

    expect(updatedEvent).toMatchObject({ _tag: 'TaskEdited', domain: 'backend', task: { domain: 'backend' } })
    const updated = created(updatedEvent === undefined ? [] : [updatedEvent])

    // Clear domain with null
    const [clearedEvent] = Result.getOrThrow(decideTask(updated, new EditTask({ ...change, domain: null }), facts))

    expect(clearedEvent).toMatchObject({ _tag: 'TaskEdited', domain: null })
    expect(clearedEvent?.task).not.toHaveProperty('domain')
  })
})
