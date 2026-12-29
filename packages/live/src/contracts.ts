import type {
  KitmanLiveClientKind,
  Session,
  SessionEnd,
  SessionUpdate,
  SessionUpdateCreate,
  LiveAckInput,
  LiveAuthenticateInput,
  LiveCursor,
  LiveWebAckInput,
  LiveWebReplayInput,
  LiveWebSubscribeInput,
  LiveEvent,
  LiveFrame,
  LivePing,
  LiveSubscriptionStatus,
  LivePresenceEntry,
  LivePresenceMessage,
  LivePresencePublishInput,
  LivePresenceSubscribeInput,
  LiveScope,
  LiveReplayInput,
  LiveWebReplayResult,
  LiveWebAckResult,
  LiveSubscribeInput
} from '@kitman/core/browser'
import type { LiveWireFrame } from './rpc/live-group'

export type LiveSubscription = {
  readonly subscriptionId: string
  /** Replay collection for clients that do not consume cursor-aware frames. */
  readonly events: readonly LiveEvent[]
  /** Additive framed stream for cursor-aware clients. */
  readonly frames?: readonly LiveFrame[]
  readonly scannedThrough?: LiveCursor
  readonly dispose: () => Promise<void>
}

export type LiveFrameSubscription = {
  readonly subscriptionId: string
  readonly frames: readonly LiveWireFrame[]
  readonly scannedThrough?: LiveCursor
  readonly status: () => Promise<LiveSubscriptionStatus>
  readonly dispose: () => Promise<void>
}

export type LiveEventSink = {
  readonly deliver: (event: LiveEvent) => Promise<void>
  readonly deliverBatch: (events: readonly LiveEvent[]) => Promise<void>
  readonly ping: (input: LivePing) => Promise<void>
  /** Something was missed, as where the cursor could not be resumed; everything shown must be read again. */
  readonly reset?: () => Promise<void>
}

export type LiveFrameSink = {
  readonly deliverFrame: (frame: LiveWireFrame) => Promise<void>
}

export type LivePresenceSink = {
  readonly deliverPresence: (message: LivePresenceMessage) => Promise<void>
}

export type KitmanLiveRoot = {
  readonly authenticate: (input: LiveAuthenticateInput) => Promise<KitmanLiveSession>
  /** Closes the root's connection, ending an `authenticate` still under way. */
  readonly [Symbol.dispose]?: () => void
}

export type { KitmanLiveClientKind }

export type KitmanLiveSession = {
  readonly subscribe: (input: LiveSubscribeInput, sink: LiveEventSink) => Promise<LiveSubscription>
  readonly replay: (input: LiveReplayInput) => Promise<readonly LiveEvent[]>
  readonly ack: (input: LiveAckInput) => Promise<void>
  readonly publishPresence?: (input: LivePresencePublishInput) => Promise<LivePresenceEntry>
  readonly subscribePresence?: (
    input: LivePresenceSubscribeInput,
    sink: LivePresenceSink
  ) => Promise<{
    readonly subscriptionId: string
    readonly entries: readonly LivePresenceEntry[]
    readonly dispose: () => Promise<void>
  }>
  readonly clearPresence?: (scope?: LiveScope) => Promise<void>
  readonly recordSessionUpdate?: (sessionId: string, input: SessionUpdateCreate) => Promise<SessionUpdate>
  readonly endSession?: (sessionId: string, input: SessionEnd) => Promise<Session>
  /** Registers a listener for the connection dropping; the client reconnects and resumes from its cursors. */
  readonly onBroken?: (listener: (error: Error) => void) => void
}

/** Web sessions cannot silently fall back to the legacy event stream. */
export type KitmanLiveWebSession = Omit<KitmanLiveSession, 'subscribe' | 'replay' | 'ack'> & {
  /** Explicit framed methods; web clients must not use the legacy event RPC names. */
  readonly subscribeWeb: (input: LiveWebSubscribeInput, sink: LiveFrameSink) => Promise<LiveFrameSubscription>
  readonly replayWeb: (input: LiveWebReplayInput) => Promise<LiveWebReplayResult>
  readonly ackWeb: (input: LiveWebAckInput) => Promise<LiveWebAckResult>
}

export type KitmanLiveWebRoot = {
  readonly authenticate: (input: LiveAuthenticateInput) => Promise<KitmanLiveWebSession>
  /** Closes the root's connection, ending an `authenticate` still under way. */
  readonly [Symbol.dispose]?: () => void
}
