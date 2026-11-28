import { toDate } from '@kitman/core/time'
import { LiveEventTypes } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { liveEvent, strictLiveEvent, taskLiveEvent } from './live-event-builder'

const actor = { actorId: 'actor-1', actorType: 'human' as const, userId: 'user-1' }

const base = {
  actor,
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  time: toDate('2025-01-01T00:00:00.000Z'),
  entityVersion: '7'
}

describe('strict live event builder', () => {
  test('builds a versioned strict Loop payload', () => {
    const event = strictLiveEvent({
      ...base,
      type: LiveEventTypes.LoopUpdated,
      data: {
        kind: 'loop',
        operation: 'updated',
        workspaceId: base.workspaceId,
        loopId: 'loop-1',
        name: 'Deploy',
        status: 'active'
      }
    })

    expect(event.entityVersion).toBe('7')
    expect(event.data).toEqual(expect.objectContaining({ kind: 'loop', loopId: 'loop-1' }))
    expect(event.type).toBe(LiveEventTypes.LoopUpdated)
  })

  test('normalizes a synced status change into the strict payload', () => {
    const event = taskLiveEvent({
      type: LiveEventTypes.TaskStatusChanged,
      actor,
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      taskId: 'task-1',
      time: base.time,
      data: {
        taskId: 'task-1',
        fromStatus: 'ready',
        toStatus: 'queued'
      }
    })

    expect(event.data).toEqual(
      expect.objectContaining({
        kind: 'task',
        fromStatus: 'ready',
        toStatus: 'queued'
      })
    )
  })

  test('normalizes every currently produced browser event family', () => {
    const dependency = taskLiveEvent({
      type: LiveEventTypes.TaskDependencyCreated,
      actor,
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      taskId: 'task-1',
      subject: 'dependency-1',
      time: base.time,
      data: { dependencyId: 'dependency-1', blockingTaskId: 'task-2' }
    })

    const detail = taskLiveEvent({
      type: LiveEventTypes.TaskThreadEntryCreated,
      actor,
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      taskId: 'task-1',
      subject: 'entry-1',
      time: base.time,
      data: { threadEntryId: 'entry-1', kind: 'finding' }
    })

    const session = taskLiveEvent({
      type: LiveEventTypes.SessionCreated,
      actor,
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      taskId: 'task-1',
      sessionId: 'session-1',
      time: base.time,
      data: { sessionId: 'session-1', status: 'active' }
    })

    const stepAttempt = liveEvent({
      type: LiveEventTypes.RunStepChanged,
      actor,
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      taskId: 'task-1',
      stepAttemptId: 'step-attempt-1',
      time: base.time,
      data: { stepAttemptId: 'step-attempt-1', fromStatus: 'claimed', toStatus: 'running' }
    })

    expect([dependency.data, detail.data, session.data, stepAttempt.data]).toMatchObject([
      { kind: 'task_dependency', dependencyId: 'dependency-1', dependentTaskId: 'task-1' },
      { kind: 'task_detail', detailKind: 'thread_entry', detailId: 'entry-1' },
      { kind: 'session', sessionId: 'session-1', taskId: 'task-1' },
      { kind: 'step_attempt', stepAttemptId: 'step-attempt-1', status: 'running' }
    ])
  })

  test('rejects secret-like and unprojectable payload data', () => {
    expect(() =>
      strictLiveEvent({
        ...base,
        type: LiveEventTypes.LoopUpdated,
        // SAFETY: test double; only the members this test exercises are provided.
        data: {
          kind: 'loop',
          operation: 'updated',
          workspaceId: base.workspaceId,
          loopId: 'loop-1',
          apiToken: 'secret'
        } as never
      })
    ).toThrow('Invalid strict live event payload')
    expect(() =>
      strictLiveEvent({
        ...base,
        type: LiveEventTypes.LoopUpdated,
        // SAFETY: test double; only the members this test exercises are provided.
        data: {
          kind: 'loop',
          operation: 'updated',
          workspaceId: base.workspaceId,
          loopId: 'loop-1',
          fencingToken: 'fence-1'
        } as never
      })
    ).toThrow('Invalid strict live event payload')
  })
})
