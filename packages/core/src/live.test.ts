import type * as Schema from 'effect/Schema'
import { guard, jsonSchema } from './schema'
import type { JsonObject } from './runtime-type'
import { describe, expect, test } from 'vitest'
import {
  findForbiddenLiveEventDataPath,
  LiveAckInput,
  LiveEvent,
  LiveWebEvent,
  LiveEventTypes,
  LiveAnyAckInput,
  LiveAnyReplayInput,
  LiveAnySubscribeInput,
  LiveAckResult,
  LiveCursor,
  LiveFrame,
  LiveLegacyAckInput,
  LiveLegacyReplayInput,
  LiveLegacySubscribeInput,
  LiveMutationOutcome,
  LivePayloadKinds,
  LivePresenceEntry,
  LivePresencePayload,
  LivePresenceMessage,
  LivePresencePublishInput,
  LivePresenceStates,
  LivePresenceSubscribeInput,
  LivePresenceSubscribeResult,
  LiveReplayInput,
  LiveCursorAckInput,
  LiveCursorReplayInput,
  LiveCursorSubscribeInput,
  LiveWebAckInput,
  LiveWebReplayInput,
  LiveWebSubscribeInput,
  LiveSubscribeInput,
  LiveEventPayload,
  LiveSubscribeResult,
  LiveMaxSerializedBytes,
  RunMessageLiveEventPayload,
  RunResultLiveEventPayload,
  validateLiveEvent,
  validateLivePresenceSubscribeResult,
  validateLiveWebEvent,
  validateLiveWebFrame
} from './live'
import { isValidLiveFrameOrder } from '../../live/src/validation'

function requiredFields(schema: Schema.Top) {
  // SAFETY: as above.
  return (jsonSchema(schema).required ?? []) as readonly string[]
}

describe('Live event contracts', () => {
  test('defines legacy and cursor transport inputs separately', () => {
    const legacySubscribeValidator = guard(LiveLegacySubscribeInput)
    const cursorSubscribeValidator = guard(LiveCursorSubscribeInput)
    const legacyReplayValidator = guard(LiveLegacyReplayInput)
    const cursorReplayValidator = guard(LiveCursorReplayInput)
    const legacyAckValidator = guard(LiveLegacyAckInput)
    const cursorAckValidator = guard(LiveCursorAckInput)

    expect(
      legacySubscribeValidator({
        scope: { kind: 'workspace', workspaceId: 'ws_01' },
        fromEventId: 'evt_01',
        limit: 10
      })
    ).toBe(true)
    expect(
      cursorSubscribeValidator({ scope: { kind: 'workspace', workspaceId: 'ws_01' }, afterCursor: 'cursor_01' })
    ).toBe(true)
    expect(legacyReplayValidator({ scope: { kind: 'workspace', workspaceId: 'ws_01' }, afterEventId: 'evt_01' })).toBe(
      true
    )
    expect(
      cursorReplayValidator({ scope: { kind: 'workspace', workspaceId: 'ws_01' }, afterCursor: 'cursor_01' })
    ).toBe(true)
    expect(legacyAckValidator({ scope: { kind: 'workspace', workspaceId: 'ws_01' }, eventId: 'evt_01' })).toBe(true)
    expect(
      cursorAckValidator({
        scope: { kind: 'workspace', workspaceId: 'ws_01' },
        subscriptionId: 'sub_01',
        cursor: 'cursor_01',
        frameSequence: 1
      })
    ).toBe(true)
    expect(requiredFields(LiveSubscribeResult)).toEqual(['subscriptionId', 'events'])
    expect(requiredFields(LiveAckResult)).toEqual(['eventId', 'acknowledged', 'acknowledgedAt'])
  })

  test('defines state-discriminated ephemeral presence contracts', () => {
    const publishValidator = guard(LivePresencePublishInput)
    const messageValidator = guard(LivePresenceMessage)

    expect(LivePresenceStates).toEqual(['online', 'viewing_board', 'viewing_task', 'editing', 'dragging', 'composing'])
    expect(requiredFields(LivePresenceSubscribeInput)).toEqual(['scope'])
    expect(requiredFields(LivePresenceMessage)).toEqual(['type', 'entry'])
    expect(requiredFields(LivePresenceSubscribeResult)).toEqual(['subscriptionId', 'entries'])
    expect(
      publishValidator({
        scope: { kind: 'task', workspaceId: 'ws_01', teamId: 'prj_01', taskId: 'task_01' },
        state: 'editing',
        subjectId: 'task_01',
        metadata: { field: 'status' },
        ttlSeconds: 30
      })
    ).toBe(true)
    expect(
      publishValidator({
        scope: { kind: 'task', workspaceId: 'ws_01', teamId: 'prj_01', taskId: 'task_01' },
        state: 'editing',
        metadata: { columnKey: 'done' }
      })
    ).toBe(false)
    expect(
      publishValidator({
        scope: { kind: 'task', workspaceId: 'ws_01', teamId: 'prj_01', taskId: 'task_01' },
        state: 'editing',
        ttlSeconds: 121
      })
    ).toBe(false)
    expect(
      messageValidator({
        type: 'upsert',
        entry: {
          id: 'presence_01',
          workspaceId: 'ws_01',
          scope: { kind: 'task', workspaceId: 'ws_01', teamId: 'prj_01', taskId: 'task_01' },
          state: 'viewing_task',
          metadata: {},
          actorId: 'user_01',
          actorType: 'human',
          clientKind: 'web',
          clientInstanceId: 'client_01',
          updatedAt: '2026-05-31T12:00:00.000Z',
          expiresAt: '2026-05-31T12:01:00.000Z'
        }
      })
    ).toBe(true)
  })

  test('rejects malformed live event envelopes', () => {
    const validator = guard(LiveEvent)

    const validEvent = {
      id: 'evt_01',
      specversion: '1.0',
      type: 'dev.kitman.task.updated.v1',
      source: '/workspaces/ws_01/tasks/wi_01',
      time: '2026-05-30T12:00:00.000Z',
      datacontenttype: 'application/json',
      workspaceid: 'ws_01',
      teamid: 'prj_01',
      taskid: 'wi_01',
      data: {
        changedFields: ['status']
      }
    }

    const { time: _time, ...missingTime } = validEvent

    expect(validator(validEvent)).toBe(true)
    expect(validator({ ...validEvent, specversion: '0.3' })).toBe(false)
    expect(validator({ ...validEvent, datacontenttype: 'text/plain' })).toBe(false)
    expect(validator(missingTime)).toBe(false)
  })

  test('rejects secret-like live event data keys before persistence', () => {
    expect(findForbiddenLiveEventDataPath({ changedFields: ['status'] })).toBeUndefined()
    expect(findForbiddenLiveEventDataPath({ accessToken: 'secret' })).toBe('data.accessToken')
    expect(
      findForbiddenLiveEventDataPath({ nested: { assets: [{ downloadUrl: 'https://example.com/object?sig=abc' }] } })
    ).toBe('data.nested.assets[0].downloadUrl')
    expect(
      findForbiddenLiveEventDataPath({ loopChangeId: '019f6f24-51d1-745c-9765-492312220703' }, 'data', {
        allowCanonicalIds: true
      })
    ).toBeUndefined()
    expect(
      findForbiddenLiveEventDataPath({ taskViewId: 'view-abc_01' }, 'data', { allowCanonicalIds: true })
    ).toBeUndefined()
    expect(findForbiddenLiveEventDataPath({ fencingToken: 'fence-abc' })).toBe('data.fencingToken')
    expect(findForbiddenLiveEventDataPath({ password: 'not-a-secret' })).toBe('data.password')
  })
})

describe('T1 adversarial contract probes', () => {
  const scope = { kind: 'team', workspaceId: 'ws_01', teamId: 'team_01' } as const

  const taskPayload = {
    kind: 'task',
    operation: 'updated',
    workspaceId: 'ws_01',
    teamId: 'team_01',
    taskId: 'task_01',
    status: 'ready'
  } as const

  const webEvent = {
    id: 'evt_01',
    specversion: '1.0',
    type: LiveEventTypes.TaskUpdated,
    source: '/workspaces/ws_01/teams/team_01/tasks/task_01',
    time: '2026-05-30T12:00:00.000Z',
    datacontenttype: 'application/json',
    workspaceid: 'ws_01',
    teamid: 'team_01',
    taskid: 'task_01',
    cursor: 'cursor_01',
    data: taskPayload
  } satisfies LiveWebEvent

  test('does not tighten unchanged legacy CloudEvents and separates strict web events', () => {
    const legacyValidator = guard(LiveEvent)
    const webValidator = guard(LiveWebEvent)

    const legacyEvent = {
      id: 'legacy_01',
      specversion: '1.0',
      type: 'legacy.custom.v1',
      source: 'legacy://runtime',
      time: '2026-05-30T12:00:00.000Z',
      datacontenttype: 'application/json',
      workspaceid: 'ws_01',
      data: { arbitrary: { nested: true }, legacyKind: 'preserved' }
    }

    expect(legacyValidator(legacyEvent)).toBe(true)
    expect(validateLiveEvent(legacyEvent)).toBe(true)
    expect(validateLiveEvent({ ...legacyEvent, data: { taskId: 'task_01', workspaceId: 'workspace_01' } })).toBe(true)
    expect(validateLiveEvent({ ...legacyEvent, data: { password: 'secret' } })).toBe(false)

    const longLegacyEvent = {
      ...legacyEvent,
      type: 'legacy.' + 'x'.repeat(1000),
      source: 'legacy://' + 'x'.repeat(10_000),
      subject: 'subject-' + 'x'.repeat(1000)
    }

    expect(legacyValidator(longLegacyEvent)).toBe(true)
    expect(validateLiveEvent(longLegacyEvent)).toBe(true)
    expect(webValidator({ ...webEvent, source: 'x'.repeat(513) })).toBe(false)
    expect(webValidator({ ...webEvent, subject: 'x'.repeat(241) })).toBe(false)

    const legacySecretEvent = {
      ...legacyEvent,
      data: { accessToken: 'legacy-secret', arbitrary: { authorization: 'Bearer legacy-secret' } }
    }

    expect(legacyValidator(legacySecretEvent)).toBe(true)
    expect(validateLiveEvent(legacySecretEvent)).toBe(false)
    expect(validateLiveEvent({ ...legacyEvent, data: { arbitrary: 'x'.repeat(LiveMaxSerializedBytes) } })).toBe(false)
    expect(webValidator({ ...webEvent, cursor: undefined })).toBe(false)
    expect(webValidator({ ...webEvent, data: { ...taskPayload, accessToken: 'secret' } })).toBe(false)
    expect(webValidator({ ...webEvent, data: { ...taskPayload, nested: { accessToken: 'secret' } } })).toBe(false)
  })

  test('rejects unsafe events inside framed web streams', () => {
    const bearerEvent = {
      ...webEvent,
      type: LiveEventTypes.RunMessageCreated,
      data: {
        kind: 'run_message',
        operation: 'created',
        workspaceId: 'ws_01',
        runMessageId: 'message_01',
        senderRunId: 'run_01',
        messageKind: 'progress',
        summary: 'Bearer secret-token'
      }
    }

    const frame = { kind: 'live_event', subscriptionId: 'sub_01', sequence: 1, event: bearerEvent }

    expect(guard(LiveWebEvent)(bearerEvent)).toBe(true)
    expect(validateLiveWebEvent(bearerEvent)).toBe(false)
    expect(guard(LiveFrame)(frame)).toBe(true)
    expect(validateLiveWebFrame(frame)).toBe(false)
  })

  test('enforces event type and payload pairing for strict web events', () => {
    const validator = guard(LiveWebEvent)

    expect(validator(webEvent)).toBe(true)
    expect(
      validator({
        ...webEvent,
        type: LiveEventTypes.SessionCreated,
        data: taskPayload
      })
    ).toBe(false)
  })

  test('covers strict RunMessage and RunResult payloads without raw content', () => {
    const messageValidator = guard(RunMessageLiveEventPayload)
    const resultValidator = guard(RunResultLiveEventPayload)

    expect(
      messageValidator({
        kind: 'run_message',
        operation: 'created',
        workspaceId: 'ws_01',
        runMessageId: 'message_01',
        senderRunId: 'run_01',
        messageKind: 'progress',
        summary: 'Waiting for verification.'
      })
    ).toBe(true)
    expect(
      resultValidator({
        kind: 'run_result',
        operation: 'completed',
        workspaceId: 'ws_01',
        runResultId: 'result_01',
        runId: 'run_01',
        outcome: 'succeeded',
        summary: 'Checks passed.'
      })
    ).toBe(true)
    expect(
      messageValidator({
        kind: 'run_message',
        operation: 'created',
        workspaceId: 'ws_01',
        runMessageId: 'message_01',
        senderRunId: 'run_01',
        messageKind: 'progress',
        rawTranscript: 'do not persist'
      })
    ).toBe(false)
    expect(
      validateLiveWebEvent({
        ...webEvent,
        type: LiveEventTypes.RunMessageCreated,
        data: {
          kind: 'run_message',
          operation: 'created',
          workspaceId: 'ws_01',
          runMessageId: 'message_01',
          senderRunId: 'run_01',
          messageKind: 'progress',
          summary: 'safe summary'
        }
      })
    ).toBe(true)
  })

  test('accepts exactly one complete framed stream with monotonic sequence metadata', () => {
    const validator = guard(LiveFrame)

    const frames: readonly [LiveFrame, LiveFrame, LiveFrame, LiveFrame] = [
      { kind: 'replay_event', subscriptionId: 'sub_01', sequence: 1, event: webEvent },
      { kind: 'replay_complete', subscriptionId: 'sub_01', sequence: 2, scannedThrough: 'cursor_02' },
      { kind: 'live_watermark', subscriptionId: 'sub_01', sequence: 3, scannedThrough: 'cursor_03' },
      { kind: 'live_event', subscriptionId: 'sub_01', sequence: 4, event: webEvent }
    ]

    expect(frames.every(frame => validator(frame))).toBe(true)
    expect(isValidLiveFrameOrder(frames)).toBe(true)
    expect(isValidLiveFrameOrder([])).toBe(false)
    expect(isValidLiveFrameOrder([frames[0]])).toBe(false)
    expect(isValidLiveFrameOrder([frames[1], frames[1]])).toBe(false)
    expect(isValidLiveFrameOrder([frames[0], frames[1], { ...frames[1], sequence: 3 }, frames[3]])).toBe(false)
    expect(isValidLiveFrameOrder([frames[2], frames[1], frames[3]])).toBe(false)
    expect(isValidLiveFrameOrder([{ ...frames[0], sequence: 2 }, frames[1], frames[3]])).toBe(false)
    expect(
      isValidLiveFrameOrder([
        { ...frames[0], sequence: 1 },
        { ...frames[1], sequence: 3 },
        { ...frames[2], sequence: 2 },
        frames[3]
      ])
    ).toBe(false)
    expect(isValidLiveFrameOrder([{ ...frames[0], subscriptionId: 'sub_02' }, frames[1], frames[3]])).toBe(false)
    expect(isValidLiveFrameOrder([frames[0], frames[3], frames[1]])).toBe(false)
  })

  test('makes legacy and cursor subscribe/replay/ack inputs mutually exclusive', () => {
    const subscribeValidator = guard(LiveSubscribeInput)
    const replayValidator = guard(LiveReplayInput)
    const ackValidator = guard(LiveAckInput)
    const anySubscribeValidator = guard(LiveAnySubscribeInput)
    const anyReplayValidator = guard(LiveAnyReplayInput)
    const anyAckValidator = guard(LiveAnyAckInput)

    expect(subscribeValidator({ scope, fromEventId: 'evt_01', limit: 10 })).toBe(true)
    expect(guard(LiveWebSubscribeInput)({ scope, afterCursor: 'cursor_01', limit: 10 })).toBe(true)
    expect(guard(LiveLegacySubscribeInput)({ scope, fromEventId: 'evt_01', limit: 10 })).toBe(true)
    expect(guard(LiveCursorSubscribeInput)({ scope, afterCursor: 'cursor_01', limit: 10 })).toBe(true)
    expect(anySubscribeValidator({ scope, fromEventId: 'evt_01' })).toBe(true)
    expect(anySubscribeValidator({ scope, afterCursor: 'cursor_01' })).toBe(true)
    expect(subscribeValidator({ scope, fromEventId: 'evt_01', afterCursor: 'cursor_01' })).toBe(false)
    expect(anySubscribeValidator({ scope, fromEventId: 'evt_01', afterCursor: 'cursor_01' })).toBe(false)
    expect(replayValidator({ scope, afterEventId: 'evt_01' })).toBe(true)
    expect(guard(LiveWebReplayInput)({ scope, afterCursor: 'cursor_01' })).toBe(true)
    expect(guard(LiveLegacyReplayInput)({ scope, afterEventId: 'evt_01' })).toBe(true)
    expect(guard(LiveCursorReplayInput)({ scope, afterCursor: 'cursor_01' })).toBe(true)
    expect(replayValidator({ scope, afterEventId: 'evt_01', afterCursor: 'cursor_01' })).toBe(false)
    expect(guard(LiveLegacyAckInput)({ scope, subscriptionId: 'sub_01', eventId: 'evt_01' })).toBe(true)
    expect(guard(LiveWebAckInput)({ scope, subscriptionId: 'sub_01', cursor: 'cursor_01', frameSequence: 1 })).toBe(
      true
    )
    expect(guard(LiveCursorAckInput)({ scope, subscriptionId: 'sub_01', cursor: 'cursor_01', frameSequence: 1 })).toBe(
      true
    )
    expect(anyAckValidator({ scope, subscriptionId: 'sub_01', eventId: 'evt_01' })).toBe(true)
    expect(
      ackValidator({ scope, subscriptionId: 'sub_01', cursor: 'cursor_01', frameSequence: 1, eventId: 'evt_01' })
    ).toBe(false)
    expect(
      anyAckValidator({
        scope,
        subscriptionId: 'sub_01',
        cursor: 'cursor_01',
        frameSequence: 1,
        eventId: 'evt_01'
      })
    ).toBe(false)
    expect(anyReplayValidator({ scope, afterEventId: 'evt_01', afterCursor: 'cursor_01' })).toBe(false)
  })

  test('uses one strict 64KiB web boundary validator', () => {
    expect(LiveMaxSerializedBytes).toBe(64 * 1024)
    expect(validateLiveWebEvent(webEvent)).toBe(true)
    expect(
      validateLiveWebEvent({
        ...webEvent,
        type: LiveEventTypes.RunMessageCreated,
        data: {
          kind: 'run_message',
          operation: 'created',
          workspaceId: 'ws_01',
          runMessageId: 'message_01',
          senderRunId: 'run_01',
          messageKind: 'progress',
          summary: 'x'.repeat(65_000)
        }
      })
    ).toBe(false)
  })

  test('accepts the step changes a Run publishes, which name the Run rather than a step attempt', () => {
    const runStep = { kind: 'run', operation: 'updated', workspaceId: 'ws_01', runId: 'run_01', status: 'running' }

    expect(
      validateLiveWebEvent({
        ...webEvent,
        type: LiveEventTypes.RunStepChanged,
        data: { ...runStep, stepKey: 'ask/mood' }
      })
    ).toBe(true)
    expect(
      validateLiveWebEvent({
        ...webEvent,
        type: LiveEventTypes.RunStepChanged,
        data: { ...runStep, status: 'canceled' }
      })
    ).toBe(true)
  })

  test('applies state-specific allowlists to every presence boundary', () => {
    const publishValidator = guard(LivePresencePublishInput)
    const entryValidator = guard(LivePresenceEntry)
    const messageValidator = guard(LivePresenceMessage)

    const entry = {
      id: 'presence_01',
      workspaceId: 'ws_01',
      scope: { kind: 'task', workspaceId: 'ws_01', teamId: 'team_01', taskId: 'task_01' },
      state: 'editing',
      metadata: { field: 'status' },
      actorId: 'user_01',
      actorType: 'human',
      clientKind: 'web',
      updatedAt: '2026-05-31T12:00:00.000Z',
      expiresAt: '2026-05-31T12:01:00.000Z'
    }

    expect(publishValidator({ scope, state: 'editing', metadata: { field: 'status' } })).toBe(true)
    expect(publishValidator({ scope, state: 'editing', metadata: { columnKey: 'done' } })).toBe(false)
    expect(publishValidator({ scope, state: 'editing', metadata: { field: 'https://secret.test' } })).toBe(false)
    expect(entryValidator(entry)).toBe(true)
    expect(entryValidator({ ...entry, metadata: { columnKey: 'done' } })).toBe(false)
    expect(messageValidator({ type: 'upsert', entry: { ...entry, metadata: { comment: 'no' } } })).toBe(false)

    const resultValidator = guard(LivePresenceSubscribeResult)
    const result = { subscriptionId: 'presence_sub_01', entries: [entry] }
    expect(resultValidator(result)).toBe(true)
    expect(validateLivePresenceSubscribeResult(result)).toBe(true)

    const oversizedResult = {
      subscriptionId: 'presence_sub_01',
      entries: Array.from({ length: 500 }, () => entry)
    }

    expect(resultValidator(oversizedResult)).toBe(true)
    expect(validateLivePresenceSubscribeResult(oversizedResult)).toBe(false)
    expect(
      resultValidator({ subscriptionId: 'presence_sub_01', entries: Array.from({ length: 501 }, () => entry) })
    ).toBe(false)
  })
})

describe('T1 live collaboration contracts', () => {
  test('accepts additive cursors and strict discriminated payloads', () => {
    const payloadValidator = guard(LiveEventPayload)
    const eventValidator = guard(LiveWebEvent)

    expect(LivePayloadKinds).toEqual([
      'task',
      'task_dependency',
      'task_detail',
      'session',
      'step_attempt',
      'run_event',
      'run_message',
      'run_result',
      'loop',
      'run',
      'run_file',
      'loop_change',
      'approval',
      'runner',
      'runner_replica',
      'work_unit',
      'selector',
      'access',
      'notification',
      'task_types',
      'task_delivery',
      'task_settings',
      'decision_asker_writing',
      'decision_message',
      'decision_inbox',
      'pairing',
      'change_request'
    ])

    const taskPayload = {
      kind: 'task',
      operation: 'status_changed',
      taskId: 'task_01',
      workspaceId: 'ws_01',
      teamId: 'team_01',
      fromStatus: 'ready',
      toStatus: 'done',
      changedFields: ['status']
    }

    expect(payloadValidator(taskPayload)).toBe(true)
    expect(payloadValidator({ ...taskPayload, kind: 'unknown' })).toBe(false)
    expect(payloadValidator({ ...taskPayload, accessToken: 'secret' })).toBe(false)
    expect(payloadValidator({ ...taskPayload, title: 'x'.repeat(501) })).toBe(false)

    expect(
      eventValidator({
        id: 'evt_01',
        specversion: '1.0',
        type: LiveEventTypes.TaskStatusChanged,
        source: '/workspaces/ws_01/tasks/task_01',
        time: '2026-05-30T12:00:00.000Z',
        datacontenttype: 'application/json',
        workspaceid: 'ws_01',
        cursor: 'cursor:opaque:01',
        entityVersion: 'version_02',
        clientMutationId: 'mutation_01',
        data: taskPayload
      })
    ).toBe(true)
    expect(
      eventValidator({
        id: 'evt_secret',
        specversion: '1.0',
        type: LiveEventTypes.TaskStatusChanged,
        source: '/workspaces/ws_01/tasks/task_01',
        time: '2026-05-30T12:00:00.000Z',
        datacontenttype: 'application/json',
        workspaceid: 'ws_01',
        cursor: 'cursor:opaque:01',
        data: { ...taskPayload, accessToken: 'secret' }
      })
    ).toBe(false)
  })

  test('keeps existing non-web CloudEvents valid while making new fields additive', () => {
    const validator = guard(LiveEvent)

    expect(
      validator({
        id: 'evt_legacy',
        specversion: '1.0',
        type: LiveEventTypes.TaskUpdated,
        source: '/workspaces/ws_01/tasks/task_01',
        time: '2026-05-30T12:00:00.000Z',
        datacontenttype: 'application/json',
        workspaceid: 'ws_01',
        data: { changedFields: ['status'] }
      })
    ).toBe(true)
    expect(
      validator({
        id: 'evt_legacy_kind',
        specversion: '1.0',
        type: LiveEventTypes.TaskUpdated,
        source: '/workspaces/ws_01/tasks/task_01',
        time: '2026-05-30T12:00:00.000Z',
        datacontenttype: 'application/json',
        workspaceid: 'ws_01',
        data: { changedFields: ['status'], kind: 'legacy_status' }
      })
    ).toBe(true)
    expect(jsonSchema(LiveCursor)).toEqual(expect.objectContaining({ type: 'string', minLength: 1 }))
  })

  test('accepts only the four sequenced replay/live/watermark frame variants', () => {
    const validator = guard(LiveFrame)

    const event = {
      id: 'evt_01',
      specversion: '1.0',
      type: LiveEventTypes.TaskUpdated,
      source: '/workspaces/ws_01/tasks/task_01',
      time: '2026-05-30T12:00:00.000Z',
      datacontenttype: 'application/json',
      workspaceid: 'ws_01',
      cursor: 'cursor_01',
      data: { kind: 'task', operation: 'updated', taskId: 'task_01', workspaceId: 'ws_01' }
    }

    expect(validator({ kind: 'replay_event', subscriptionId: 'sub_01', sequence: 1, event })).toBe(true)
    expect(
      validator({
        kind: 'replay_complete',
        subscriptionId: 'sub_01',
        sequence: 2,
        scannedThrough: 'cursor_02'
      })
    ).toBe(true)
    expect(validator({ kind: 'live_event', subscriptionId: 'sub_01', sequence: 3, event })).toBe(true)
    expect(
      validator({
        kind: 'live_watermark',
        subscriptionId: 'sub_01',
        sequence: 4,
        scannedThrough: 'cursor_04',
        readAgain: true
      })
    ).toBe(true)
    expect(
      validator({ kind: 'replay_complete', subscriptionId: 'sub_01', sequence: 0, scannedThrough: 'cursor_02' })
    ).toBe(false)
    expect(validator({ kind: 'unknown_frame', subscriptionId: 'sub_01', sequence: 5 })).toBe(false)
  })

  test('defines bounded, discriminated mutation outcomes', () => {
    const validator = guard(LiveMutationOutcome)
    const common = { clientMutationId: 'mutation_01' }

    expect(
      validator({
        ...common,
        outcome: 'committed',
        cursor: 'cursor_01',
        entityVersion: 'version_02'
      })
    ).toBe(true)
    expect(validator({ ...common, outcome: 'already_applied', cursor: 'cursor_01' })).toBe(true)
    expect(validator({ ...common, outcome: 'rejected', reasonCode: 'not_authorized' })).toBe(true)
    expect(validator({ ...common, outcome: 'conflicted', reasonCode: 'stale_base', currentCursor: 'cursor_02' })).toBe(
      true
    )
    expect(validator({ ...common, outcome: 'accepted' })).toBe(false)
    expect(validator({ ...common, outcome: 'rejected', reasonCode: 'x', token: 'secret' })).toBe(false)
  })

  test('uses allowlisted, state-discriminated presence payloads', () => {
    const validator = guard(LivePresencePayload)
    const scope = { kind: 'task', workspaceId: 'ws_01', teamId: 'team_01', taskId: 'task_01' }

    expect(validator({ state: 'editing', scope, subjectId: 'task_01', metadata: { field: 'status' } })).toBe(true)
    expect(validator({ state: 'dragging', scope, metadata: { columnKey: 'done' } })).toBe(true)
    expect(validator({ state: 'editing', scope, metadata: { comment: 'private text' } })).toBe(false)
    expect(validator({ state: 'unknown', scope, metadata: {} })).toBe(false)
  })
})

describe('decision live events', () => {
  const event = (type: string, data: JsonObject) => ({
    id: 'event_01',
    specversion: '1.0',
    type,
    source: 'kitman.decision',
    time: '2026-12-21T10:00:00.000Z',
    datacontenttype: 'application/json',
    workspaceid: 'ws_01',
    cursor: 'cursor_01',
    data
  })

  test.each(['question', 'proposal'])("carry a %s's writing state, started or ended", ref => {
    const data = {
      kind: 'decision_asker_writing',
      operation: 'changed',
      workspaceId: 'ws_01',
      decision: { ref, id: 'decision_01' },
      state: 'started'
    }

    expect(validateLiveWebEvent(event(LiveEventTypes.DecisionAskerWriting, data))).toBe(true)
    expect(validateLiveWebEvent(event(LiveEventTypes.DecisionAskerWriting, { ...data, state: 'typing' }))).toBe(false)
    expect(
      validateLiveWebEvent(event(LiveEventTypes.DecisionAskerWriting, { ...data, decision: { ref: 'task', id: 'x' } }))
    ).toBe(false)
  })

  test('carry a decision inbox change with an optional count', () => {
    const data = {
      kind: 'decision_inbox',
      operation: 'changed',
      workspaceId: 'ws_01',
      count: 3
    }

    expect(validateLiveWebEvent(event(LiveEventTypes.DecisionInboxChanged, data))).toBe(true)
    expect(
      validateLiveWebEvent(
        event(LiveEventTypes.DecisionInboxChanged, {
          kind: 'decision_inbox',
          operation: 'changed',
          workspaceId: 'ws_01'
        })
      )
    ).toBe(true)
    expect(validateLiveWebEvent(event(LiveEventTypes.DecisionInboxChanged, { ...data, count: -1 }))).toBe(false)
  })
})

describe('Live event type constants', () => {
  test('defines reverse-DNS event types for live product domains', () => {
    expect(LiveEventTypes.TaskUpdated).toBe('dev.kitman.task.updated.v1')
    expect(LiveEventTypes.TaskDependencyCreated).toBe('dev.kitman.task.dependency.created.v1')
    expect(LiveEventTypes.TaskThreadEntryCreated).toBe('dev.kitman.task.thread_entry.created.v1')
    expect(LiveEventTypes.ChangeRequestReviewRecorded).toBe('dev.kitman.change_request.review.recorded.v1')
    expect(LiveEventTypes.SessionUpdateCreated).toBe('dev.kitman.session.update.created.v1')
    expect(LiveEventTypes.MemoryDeprecated).toBe('dev.kitman.memory.deprecated.v1')
    expect(LiveEventTypes.McpBridgeResourceUpdated).toBe('dev.kitman.bridge.mcp.resource.updated.v1')
    expect(LiveEventTypes.A2aBridgeTaskStatusUpdated).toBe('dev.kitman.bridge.a2a.task_status.updated.v1')
  })
})
