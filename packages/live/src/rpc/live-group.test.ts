import { LiveEventTypes } from '@kitman/core'
import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import { LiveWebSubscriptionMessage } from './live-group'

const eventFrame = (type: string) => ({
  kind: 'live_event',
  subscriptionId: 'sub',
  sequence: 3,
  event: {
    id: 'evt-1',
    specversion: '1.0',
    type,
    source: '/workspaces/ws_1',
    time: '2026-01-01T00:00:00.000Z',
    datacontenttype: 'application/json',
    workspaceid: 'ws_1',
    cursor: 'cursor-1',
    data: { kind: 'change_request', operation: 'updated', workspaceId: 'ws_1', changeRequestId: 'change-1' }
  }
})

describe('the live web stream', () => {
  const read = Schema.decodeUnknownSync(LiveWebSubscriptionMessage)

  it('reads an event of a type this client does not know as a place in the stream', () => {
    const known = eventFrame(LiveEventTypes.ChangeRequestMerged)
    const { event: _event, ...place } = known

    expect(read({ _tag: 'Frame', frame: known })).toEqual({ _tag: 'Frame', frame: known })
    expect(
      read({ _tag: 'Opened', subscriptionId: 'sub', frames: [known, eventFrame('dev.kitman.not_yet_known.v1')] })
    ).toEqual({ _tag: 'Opened', subscriptionId: 'sub', frames: [known, place] })
  })
})
