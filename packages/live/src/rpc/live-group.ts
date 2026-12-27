import {
  LiveAckInput,
  LiveAckResult,
  LiveEvent,
  LiveFrame,
  LivePresenceEntry,
  LivePresenceMessage,
  LivePresencePublishInput,
  LivePresenceSubscribeInput,
  LiveReplayInput,
  LiveScope,
  LiveSubscribeInput,
  LiveSubscriptionStatus,
  LiveWebAckInput,
  LiveWebAckResult,
  LiveWebReplayInput,
  LiveWebReplayResult,
  LiveWebSubscribeInput,
  Session,
  SessionEnd,
  SessionUpdate,
  SessionUpdateCreate
} from '@kitman/core/browser'
import * as Schema from 'effect/Schema'
import { Rpc, RpcGroup, RpcMiddleware } from 'effect/rpc'

/** Request headers that identify a live client; the bearer travels as `authorization`. */
export const LiveHeaders = {
  workspaceId: 'x-kitman-workspace-id',
  clientKind: 'x-kitman-client-kind',
  clientInstanceId: 'x-kitman-client-instance-id'
} as const

/** Every live failure. `recovery: 'reauthenticate'` tells a client to fetch new credentials. */
export class LiveRpcError extends Schema.TaggedError<LiveRpcError>()('LiveRpcError', {
  code: Schema.String,
  message: Schema.String,
  status: Schema.Finite,
  reasonCode: Schema.optional(Schema.String),
  recovery: Schema.optional(Schema.Literal('reauthenticate'))
}) {}

/** Authenticates a connection on its first call and authorizes every call after it. */
export class LiveAuthentication extends RpcMiddleware.Service<LiveAuthentication>()('LiveAuthentication', {
  error: LiveRpcError
}) {}

const Cursor = Schema.String

export const LiveSubscriptionOpened = Schema.TaggedStruct('Opened', {
  subscriptionId: Schema.String,
  events: Schema.Array(LiveEvent),
  scannedThrough: Schema.optional(Cursor)
})

export const LiveSubscriptionEvent = Schema.TaggedStruct('Event', { event: LiveEvent })

export const LiveSubscriptionMessage = Schema.Union([LiveSubscriptionOpened, LiveSubscriptionEvent])

/**
 * A frame as it arrives. A page can be older than the API that serves it, so its event may be one the page does not
 * know; of that only the place in the stream is read.
 */
export const LiveWireFrame = Schema.Union([
  LiveFrame,
  Schema.Struct({
    kind: Schema.Literals(['replay_event', 'live_event']),
    subscriptionId: Schema.String,
    sequence: Schema.Int
  })
])

export type LiveWireFrame = (typeof LiveWireFrame)['Type']

export const LiveWebSubscriptionOpened = Schema.TaggedStruct('Opened', {
  subscriptionId: Schema.String,
  frames: Schema.Array(LiveWireFrame),
  scannedThrough: Schema.optional(Cursor)
})

export const LiveWebSubscriptionFrame = Schema.TaggedStruct('Frame', { frame: LiveWireFrame })

export const LiveWebSubscriptionMessage = Schema.Union([LiveWebSubscriptionOpened, LiveWebSubscriptionFrame])

export const LivePresenceSubscriptionOpened = Schema.TaggedStruct('Opened', {
  subscriptionId: Schema.String,
  entries: Schema.Array(LivePresenceEntry)
})

export const LivePresenceSubscriptionUpdate = Schema.TaggedStruct('Presence', {
  message: LivePresenceMessage
})

export const LivePresenceSubscriptionMessage = Schema.Union([
  LivePresenceSubscriptionOpened,
  LivePresenceSubscriptionUpdate
])

/** The live channel for the web app, the TUI and the MCP and A2A bridges. */
export class LiveRpcs extends RpcGroup.make(
  Rpc.make('Session', {
    success: Schema.Struct({ workspaceId: Schema.String, clientKind: Schema.String }),
    error: LiveRpcError
  }),
  Rpc.make('Subscribe', {
    payload: LiveSubscribeInput,
    success: LiveSubscriptionMessage,
    error: LiveRpcError,
    stream: true
  }),
  Rpc.make('Replay', {
    payload: LiveReplayInput,
    success: Schema.Array(LiveEvent),
    error: LiveRpcError
  }),
  Rpc.make('Ack', {
    payload: LiveAckInput,
    success: LiveAckResult,
    error: LiveRpcError
  }),
  Rpc.make('SubscribeWeb', {
    payload: LiveWebSubscribeInput,
    success: LiveWebSubscriptionMessage,
    error: LiveRpcError,
    stream: true
  }),
  Rpc.make('SubscriptionStatus', {
    payload: { subscriptionId: Schema.String },
    success: LiveSubscriptionStatus,
    error: LiveRpcError
  }),
  Rpc.make('ReplayWeb', {
    payload: LiveWebReplayInput,
    success: LiveWebReplayResult,
    error: LiveRpcError
  }),
  Rpc.make('AckWeb', {
    payload: LiveWebAckInput,
    success: LiveWebAckResult,
    error: LiveRpcError
  }),
  Rpc.make('PublishPresence', {
    payload: LivePresencePublishInput,
    success: LivePresenceEntry,
    error: LiveRpcError
  }),
  Rpc.make('SubscribePresence', {
    payload: LivePresenceSubscribeInput,
    success: LivePresenceSubscriptionMessage,
    error: LiveRpcError,
    stream: true
  }),
  Rpc.make('ClearPresence', {
    payload: { scope: Schema.optional(LiveScope) },
    error: LiveRpcError
  }),
  Rpc.make('RecordSessionUpdate', {
    payload: { sessionId: Schema.String, input: SessionUpdateCreate },
    success: SessionUpdate,
    error: LiveRpcError
  }),
  Rpc.make('EndSession', {
    payload: { sessionId: Schema.String, input: SessionEnd },
    success: Session,
    error: LiveRpcError
  })
).middleware(LiveAuthentication) {}
