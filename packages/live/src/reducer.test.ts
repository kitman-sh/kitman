import { LiveEventTypes, type LiveEvent } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { applyLiveEvent, applyLiveEvents, applyLiveFrames, createLiveProjectionState } from './index'

const baseEvent = (overrides: Partial<LiveEvent>): LiveEvent => ({
  id: 'evt-1',
  specversion: '1.0',
  type: LiveEventTypes.TaskStatusChanged,
  source: '/workspaces/ws_1/tasks/task-1',
  subject: 'task-1',
  time: '2026-05-31T12:00:00.000Z',
  datacontenttype: 'application/json',
  workspaceid: 'ws_1',
  teamid: 'team-1',
  taskid: 'task-1',
  data: {},
  ...overrides
})

describe('live reducers', () => {
  test('deduplicates events without reordering the server-provided batch', () => {
    const initial = createLiveProjectionState({
      tasks: {
        'task-1': { id: 'task-1', workspaceId: 'ws_1', teamId: 'team-1', status: 'ready' }
      }
    })

    const later = baseEvent({ id: 'evt-2', time: '2026-05-31T12:02:00.000Z', data: { from: 'review', to: 'done' } })
    const earlier = baseEvent({ id: 'evt-1', time: '2026-05-31T12:01:00.000Z', data: { from: 'ready', to: 'review' } })

    const next = applyLiveEvents(initial, [later, earlier, later])

    expect(next.tasks['task-1']).toMatchObject({ status: 'review' })
    expect(next.statuses.tasks['task-1']).toBe('review')
    expect(next.appliedEventIds).toEqual(['evt-2', 'evt-1'])
  })

  test('passes over an event it shows nothing of and applies the ones after it', () => {
    const next = applyLiveEvents(createLiveProjectionState(), [
      baseEvent({ id: 'evt-1', type: LiveEventTypes.ChangeRequestUpdated, data: { changeRequestId: 'cr-1' } }),
      baseEvent({ id: 'evt-2', data: { from: 'ready', to: 'review' } })
    ])

    expect(next.statuses.tasks['task-1']).toBe('review')
    expect(next.appliedEventIds).toEqual(['evt-1', 'evt-2'])
  })

  test('rejects shuffled or incomplete framed transport atomically', () => {
    const initial = createLiveProjectionState({ tasks: { 'task-1': { id: 'task-1', status: 'ready' } } })

    const result = applyLiveFrames(initial, [
      { kind: 'replay_complete', subscriptionId: 'sub-1', sequence: 2, scannedThrough: 'cursor-2' }
    ])

    expect(result.ok).toBe(false)
    expect(result.state.tasks['task-1']?.status).toBe('ready')

    if (result.ok) throw new Error('expected recovery')
    expect(result.recovery.code).toBe('malformed_frame')
  })

  test('treats zero-visible and auth-filtered replay as complete at its scanned watermark', () => {
    const result = applyLiveFrames(createLiveProjectionState(), [
      { kind: 'replay_complete', subscriptionId: 'sub-empty', sequence: 1, scannedThrough: 'opaque-filtered-position' }
    ])

    if (!result.ok) throw new Error(result.recovery.message)

    expect(result.state.appliedEventIds).toEqual([])
    expect(result.state.pendingCursor).toBe('opaque-filtered-position')
    expect(result.state.isComplete).toBe(false)
    expect(result.state.replayWatermarkApplied).toBe(true)
  })

  test('rejects a shuffled frame across batches without cursor arithmetic', () => {
    const replay = applyLiveFrames(createLiveProjectionState(), [
      { kind: 'replay_complete', subscriptionId: 'sub-1', sequence: 1, scannedThrough: 'cursor-0' }
    ])

    if (!replay.ok) throw new Error(replay.recovery.message)

    const shuffled = applyLiveFrames(replay.state, [
      { kind: 'live_watermark', subscriptionId: 'sub-1', sequence: 3, scannedThrough: 'cursor-2' }
    ])

    expect(shuffled.ok).toBe(false)
  })

  test('applies a bounded 500-event replay batch idempotently', () => {
    const events = Array.from({ length: 500 }, (_, index) =>
      baseEvent({ id: `evt-${index}`, data: { taskId: 'task-1', to: index % 2 === 0 ? 'ready' : 'review' } })
    )

    const next = applyLiveEvents(createLiveProjectionState(), [...events, ...events])

    expect(next.appliedEventIds).toHaveLength(500)
    expect(next.tasks['task-1']?.status).toBe('review')
  })

  test('applies 500 validated replay frames atomically before the watermark is published', () => {
    const frames = Array.from({ length: 500 }, (_, index) => ({
      kind: 'replay_event',
      subscriptionId: 'sub-500',
      sequence: index + 1,
      event: {
        id: `web-${index}`,
        specversion: '1.0',
        type: LiveEventTypes.TaskUpdated,
        source: '/tasks/task-1',
        subject: 'task-1',
        time: '2026-05-31T12:00:00.000Z',
        datacontenttype: 'application/json',
        workspaceid: 'ws_1',
        teamid: 'team-1',
        cursor: `cursor-${index}`,
        data: {
          kind: 'task',
          operation: 'updated',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          taskId: 'task-1',
          status: 'done'
        }
      }
    }))

    const result = applyLiveFrames(createLiveProjectionState(), [
      ...frames,
      { kind: 'replay_complete', subscriptionId: 'sub-500', sequence: 501, scannedThrough: 'cursor-500' }
    ])

    if (!result.ok) throw new Error(result.recovery.message)

    expect(result.state.appliedEventIds).toHaveLength(500)
    expect(result.state.pendingCursor).toBe('cursor-500')
    expect(result.state.appliedCursor).toBeUndefined()
  }, 15_000)

  test('teams distinct detail-family identifiers without collapsing to subjects', () => {
    const families: Array<[LiveEvent['type'], string, string]> = [
      [LiveEventTypes.TaskThreadEntryCreated, 'entryId', 'entry-1'],
      [LiveEventTypes.TaskQuestionPosted, 'questionId', 'question-1'],
      [LiveEventTypes.TaskAnswerPosted, 'answerId', 'answer-1'],
      [LiveEventTypes.RunEventCreated, 'runEventId', 'run-event-1'],
      [LiveEventTypes.RunMessageCreated, 'runMessageId', 'run-message-1'],
      [LiveEventTypes.RunResultRecorded, 'runResultId', 'run-result-1']
    ]

    const next = applyLiveEvents(
      createLiveProjectionState(),
      families.map(([type, key, id]) =>
        baseEvent({ id: `event-${id}`, type, subject: 'shared-subject', data: { [key]: id } })
      )
    )

    expect(Object.keys(next.entities.details ?? {})).toEqual(families.map(([, , id]) => id))
  })

  test('updates task, session, StepAttempt, memory, asset, link, and status projections', () => {
    const next = applyLiveEvents(createLiveProjectionState(), [
      baseEvent({ id: 'evt-task', type: LiveEventTypes.TaskStatusChanged, data: { from: 'ready', to: 'review' } }),
      baseEvent({
        id: 'evt-session',
        type: LiveEventTypes.SessionCreated,
        sessionid: 'session-1',
        data: { sessionId: 'session-1', status: 'active' }
      }),
      baseEvent({
        id: 'evt-run',
        type: LiveEventTypes.RunStepChanged,
        loopstepattemptid: 'step-attempt-1',
        data: { stepAttemptId: 'step-attempt-1', status: 'pending', runtimeKind: 'local-tui' }
      }),
      baseEvent({
        id: 'evt-memory',
        type: LiveEventTypes.MemoryProposed,
        memoryid: 'memory-1',
        data: { memoryId: 'memory-1', scopeType: 'task', scopeId: 'task-1', status: 'proposed', confidence: 'medium' }
      }),
      baseEvent({
        id: 'evt-asset',
        type: LiveEventTypes.TaskAssetCreated,
        data: { assetId: 'asset-1', status: 'pending', filename: 'result.txt', contentType: 'text/plain', byteSize: 12 }
      }),
      baseEvent({
        id: 'evt-link',
        type: LiveEventTypes.TaskLinkCreated,
        data: { linkId: 'link-1', kind: 'merge_request', provider: 'gitlab' }
      })
    ])

    expect(next.tasks['task-1']).toMatchObject({ id: 'task-1', status: 'review' })
    expect(next.sessions['session-1']).toMatchObject({ id: 'session-1', status: 'active' })
    expect(next.stepAttempts['step-attempt-1']).toMatchObject({
      id: 'step-attempt-1',
      status: 'pending',
      runtimeKind: 'local-tui'
    })
    expect(next.memories['memory-1']).toMatchObject({ id: 'memory-1', status: 'proposed', confidence: 'medium' })
    expect(next.assets['asset-1']).toMatchObject({ id: 'asset-1', status: 'pending', filename: 'result.txt' })
    expect(next.links['link-1']).toMatchObject({
      id: 'link-1',
      kind: 'merge_request',
      provider: 'gitlab',
      deleted: false
    })
    expect(next.statuses).toMatchObject({
      tasks: { 'task-1': 'review' },
      sessions: { 'session-1': 'active' },
      stepAttempts: { 'step-attempt-1': 'pending' },
      memories: { 'memory-1': 'proposed' },
      assets: { 'asset-1': 'pending' }
    })
  })

  test('tracks a synced status change while leaving Task member changes to query reconciliation', () => {
    const next = applyLiveEvents(createLiveProjectionState(), [
      baseEvent({
        id: 'evt-status',
        type: LiveEventTypes.TaskStatusChanged,
        data: { taskId: 'task-1', fromStatus: 'ready', toStatus: 'review' }
      }),
      baseEvent({
        id: 'evt-task-member',
        type: LiveEventTypes.TaskMemberChanged,
        data: { taskId: 'task-1', changedFields: ['members'] }
      })
    ])

    expect(next.tasks['task-1']).toMatchObject({
      id: 'task-1',
      status: 'review'
    })
    expect(next.statuses.tasks['task-1']).toBe('review')
  })

  test('preserves and sanitizes redacted TaskDependency stubs from live events', () => {
    const dependency = {
      id: 'dep-1',
      workspaceId: 'ws_1',
      dependentTask: {
        redacted: false,
        taskId: 'task-1',
        teamId: 'team-1',
        title: 'Current task',
        status: 'ready'
      },
      blockingTask: { redacted: true, teamId: 'team-secret', title: 'Leaked title', status: 'done' },
      createdAt: '2026-05-31T12:00:00.000Z',
      updatedAt: '2026-05-31T12:00:00.000Z'
    }

    const created = applyLiveEvent(
      createLiveProjectionState(),
      baseEvent({
        id: 'evt-dependency',
        type: LiveEventTypes.TaskDependencyCreated,
        data: { dependencyId: 'dep-1', dependency }
      })
    )

    expect(created.dependencies['dep-1']?.blockingTask).toEqual({ redacted: true, teamId: 'team-secret' })
  })
})
