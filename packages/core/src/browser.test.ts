import { describe, expect, test } from 'vitest'
import { LiveEvent, LiveEventTypes, LiveMaxSerializedBytes, redactDurableSurface, validateLiveEvent } from './browser'

describe('browser-safe core entry', () => {
  test('exposes runtime values needed by browser clients without the server barrel', () => {
    expect(LiveEventTypes.TaskUpdated).toBe('dev.kitman.task.updated.v1')
    expect(LiveEvent.fields.data).toBeDefined()
    expect(LiveMaxSerializedBytes).toBe(64 * 1024)
    expect(
      validateLiveEvent({
        id: 'event-1',
        specversion: '1.0',
        type: LiveEventTypes.TaskUpdated,
        source: 'test',
        time: '2025-01-01T00:00:00.000Z',
        datacontenttype: 'application/json',
        workspaceid: 'workspace-1',
        data: {}
      })
    ).toBe(true)
    expect(redactDurableSurface({ token: 'secret' }).value).toEqual({ token: '[REDACTED:credential]' })
  })
})
