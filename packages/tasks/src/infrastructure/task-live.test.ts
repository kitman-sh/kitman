import { describe, expect, test } from 'vitest'
import {
  Task,
  TaskAssigned,
  TaskCreated,
  TaskEdited,
  TaskId,
  TaskRepositorySet,
  TaskStateChanged,
  TeamId,
  UserId,
  TaskTypeId,
  WorkflowStateId
} from '../domain'
import { taskLiveChange } from './task-live'

const at = new Date('2026-10-14T10:00:00.000Z')

const ada = UserId.make('ada')

const fields = {
  id: TaskId.make('task-1'),
  workspaceId: 'ws-1',
  teamId: TeamId.make('team-1'),
  number: 7,
  key: 'ENG-7',
  title: 'Ship it',
  acceptanceCriteria: [],
  outOfScope: [],
  typeId: TaskTypeId.make('feature'),
  stateId: WorkflowStateId.make('s2'),
  stateCategory: 'unstarted',
  priority: 'none',
  creator: { type: 'human', id: ada },
  origin: { kind: 'manual' },
  labelIds: [],
  sortKey: 'a0',
  createdAt: at,
  updatedAt: at,
  revision: 3
} satisfies ConstructorParameters<typeof Task>[0]

const task = new Task(fields)

const by = { actor: { type: 'human', id: ada } as const, cause: { kind: 'person', userId: ada } as const, at }

describe('a Task change on the live channel', () => {
  test("invalidates the Task, its Team's lists and its creator's lists", () => {
    expect(taskLiveChange(new TaskCreated({ task, ...by }))).toEqual({
      type: 'dev.kitman.task.created.v1',
      teamId: 'team-1',
      keys: ['task:task-1', 'team:team-1:tasks', 'workspace:ws-1:tasks', 'user:ada:tasks'],
      data: {
        kind: 'task',
        operation: 'created',
        workspaceId: 'ws-1',
        taskId: 'task-1',
        title: 'Ship it',
        entityVersion: '3'
      }
    })
  })

  test('invalidates the lists of the assignee it gained and the one it lost', () => {
    const assigned = new Task({ ...fields, assigneeId: UserId.make('bob') })

    expect(
      taskLiveChange(
        new TaskAssigned({
          task: assigned,
          assigneeId: UserId.make('bob'),
          previousAssigneeId: UserId.make('cy'),
          ...by
        })
      )
    ).toMatchObject({
      type: 'dev.kitman.task.updated.v1',
      keys: [
        'task:task-1',
        'team:team-1:tasks',
        'workspace:ws-1:tasks',
        'user:ada:tasks',
        'user:bob:tasks',
        'user:cy:tasks'
      ],
      data: { operation: 'assignment_changed', changedFields: ['assigneeId'] }
    })
  })

  test('reports a state change as a status change', () => {
    expect(
      taskLiveChange(
        new TaskStateChanged({
          task,
          fromStateId: WorkflowStateId.make('s1'),
          fromCategory: 'backlog',
          toStateId: WorkflowStateId.make('s2'),
          ...by
        })
      )
    ).toMatchObject({
      type: 'dev.kitman.task.status.changed.v1',
      data: { operation: 'status_changed', from: 's1', to: 's2' }
    })
  })

  test("names the Task's Team and the repository it changed, so the Team's subscribers see it", () => {
    const inRepository = new Task({ ...fields, repoBindingId: 'repository-1' })

    expect(
      taskLiveChange(new TaskRepositorySet({ task: inRepository, repoBindingId: 'repository-1', ...by }))
    ).toMatchObject({
      teamId: fields.teamId,
      data: { changedFields: ['repoBindingId'] }
    })
  })

  test("leaves an agent creator's lists alone", () => {
    const byAgent = new Task({ ...fields, creator: { type: 'agent', id: 'agent-1' } })

    expect(taskLiveChange(new TaskEdited({ task: byAgent, title: 'Ship it', ...by })).keys).toEqual([
      'task:task-1',
      'team:team-1:tasks',
      'workspace:ws-1:tasks'
    ])
  })
})
