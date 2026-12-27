import type {
  LiveAckInput,
  LiveAuthenticateInput,
  LiveEvent,
  LiveFrame,
  LivePresenceEntry,
  LivePresencePublishInput,
  LivePresenceSubscribeInput,
  LiveReplayInput,
  LiveScope,
  LiveSubscribeInput,
  LiveWebAckInput,
  LiveWebSubscribeInput,
  LiveSubscriptionStatus
} from '@kitman/core/browser'
import { isLiveEvent, isLiveFrame } from './validation'
import type {
  KitmanLiveRoot,
  KitmanLiveSession,
  KitmanLiveWebRoot,
  KitmanLiveWebSession,
  LiveEventSink,
  LiveFrameSink,
  LiveSubscription,
  LivePresenceSink
} from './contracts'
import type { LiveWireFrame } from './rpc/live-group'

export type LiveConnectionState = 'disconnected' | 'connecting' | 'replaying' | 'caught_up' | 'degraded'

type LiveRecoveryContext = {
  readonly intentId: string
  readonly subscriptionId?: string
}

interface KitmanLiveClientOptions {
  readonly root: KitmanLiveRoot | KitmanLiveWebRoot
  readonly auth: LiveAuthenticateInput
  readonly refreshAuth?: () => LiveAuthenticateInput | Promise<LiveAuthenticateInput>
  readonly maxBufferedEvents?: number
  readonly onResyncRequired?: (scope: LiveScope, context: LiveRecoveryContext) => void | Promise<void>
  readonly onRecoveryRequired?: (scope: LiveScope, reason: string, context: LiveRecoveryContext) => void | Promise<void>
  readonly onStateChange?: (state: LiveConnectionState) => void
  readonly heartbeatIntervalMs?: number
}

export interface ManagedLiveSubscription {
  readonly subscriptionId: string
  readonly scope: LiveScope
  readonly intentId: string
  readonly lastAcknowledgedCursor: string | undefined
  readonly close: () => Promise<void>
}

export interface ManagedPresenceSubscription {
  readonly subscriptionId: string
  readonly entries: readonly LivePresenceEntry[]
  readonly close: () => Promise<void>
}

type LegacyRecord = {
  readonly input: LiveSubscribeInput
  readonly sink: LiveEventSink
  remote: LiveSubscription | undefined
  subscriptionId: string | undefined
  closed: boolean
  lastEventId: string | undefined
  readonly deliveredEventIds: Set<string>
  queuedEvents: number
  /** Settles once everything handed to the sink so far is delivered, or failed. */
  deliveries: Promise<void>
  readonly maxBufferedEvents: number
}

type WebRecord = {
  readonly input: LiveWebSubscribeInput
  readonly sink: LiveEventSink
  /** The connection its stream runs over, which takes its acknowledgements. */
  connection: LiveConnection
  remote: Awaited<ReturnType<KitmanLiveWebSession['subscribeWeb']>> | undefined
  subscriptionId: string | undefined
  closed: boolean
  replayComplete: boolean
  liveWatermark: boolean
  authValid: boolean
  queue: LiveFrame[]
  pendingFrames: LiveWireFrame[]
  /** An event was passed over since the last acknowledgement. */
  missed: boolean
  ready: boolean
  inflightFrames: number
  seenEventIds: Set<string>
  seenEventCursors: Set<string>
  stagedEventIds: Set<string>
  stagedEventCursors: Set<string>
  processing: Promise<void>
  lastSequence: number
  lastAcknowledgedCursor: string | undefined
  lastAcknowledgedSequence: number | undefined
  readonly seenSequences: Set<number>
  readonly maxBufferedEvents: number
  heartbeatTimer: ReturnType<typeof setInterval> | undefined
  missedHeartbeats: number
  heartbeatInFlight: boolean
  streamGeneration: number
  readonly intentId: string
}

type PresenceRecord = {
  readonly input: LivePresenceSubscribeInput
  readonly sink: LivePresenceSink
  remote: Awaited<ReturnType<NonNullable<KitmanLiveSession['subscribePresence']>>> | undefined
  subscriptionId: string | undefined
  entries: readonly LivePresenceEntry[]
  closed: boolean
}

type LiveSession = KitmanLiveSession | KitmanLiveWebSession

/** A connection is over once it dropped, was replaced or was let go of. Nothing attached over it outlives it. */
type LiveConnection = { readonly session: LiveSession; over: boolean }

export function createKitmanLiveClient(options: KitmanLiveClientOptions) {
  return new KitmanLiveClient(options)
}

export class KitmanLiveClient {
  private connection: LiveConnection | undefined
  private connecting: Promise<LiveConnection> | undefined
  /** The one flow that reconnects, while it runs. */
  private reconnecting: Promise<void> | undefined
  /** Aborted by a disconnect, after which the client opens nothing more. */
  private readonly ended = new AbortController()
  private stateValue: LiveConnectionState = 'disconnected'
  // What is attached, and attached again after a drop. A subscription is listed once its first attach is done.
  private readonly legacySubscriptions = new Set<LegacyRecord>()
  private readonly webSubscriptions = new Set<WebRecord>()
  private readonly presenceSubscriptions = new Set<PresenceRecord>()
  /** What closes each subscription that is attached for the first time, and so is not listed yet. */
  private readonly attaching = new Set<() => Promise<void>>()
  private nextIntentId = 0

  constructor(private readonly options: KitmanLiveClientOptions) {}

  get state() {
    return this.stateValue
  }

  async connect() {
    await this.connected()
  }

  /** The connection being opened, the one there is, or a new one. */
  private async connected() {
    if (this.connecting === undefined && this.connection !== undefined) return this.connection
    this.connecting ??= this.open().finally(() => (this.connecting = undefined))

    return this.connecting
  }

  private async open() {
    const { signal } = this.ended
    signal.throwIfAborted()
    this.setState('connecting')

    try {
      const auth = this.options.refreshAuth === undefined ? this.options.auth : await this.options.refreshAuth()
      signal.throwIfAborted()
      const connection: LiveConnection = { session: await this.options.root.authenticate(auth), over: false }
      signal.throwIfAborted()
      this.connection = connection
      connection.session.onBroken?.(() => {
        if (connection.over) return
        connection.over = true
        this.setState('degraded')
        void this.reconnect()
      })
      // A framed web session is not caught up until every subscription has passed its gates.
      this.setState(isWebSession(connection.session) ? 'replaying' : 'caught_up')

      return connection
    } catch (error) {
      this.setState('degraded')
      throw error
    }
  }

  /** Lets go of everything, for good: a client is used once. */
  async disconnect() {
    const { connection, connecting } = this
    const session = connection?.over === false ? connection.session : undefined
    this.ended.abort(new Error('Live session is unavailable'))
    this.connection = undefined

    if (connection !== undefined) connection.over = true

    // A connect under way retries while the API is unreachable; closing the root ends it rather than wait forever.
    if (connecting !== undefined) this.options.root[Symbol.dispose]?.()
    await connecting?.catch(() => {})

    for (const close of this.attaching) await close()

    for (const record of this.legacySubscriptions) await this.closeLegacy(record)

    for (const record of this.webSubscriptions) await this.closeWeb(record)

    for (const record of this.presenceSubscriptions) await this.closePresence(record)
    await session?.clearPresence?.().catch(() => {})
    this.setState('disconnected')
  }

  /** Attaches everything over a new connection, joining the flow that does so after a drop. */
  async reconnect() {
    await (this.reconnecting ??= this.keepReconnecting())
  }

  /** Backs off while the control plane is unreachable. A drop meanwhile ends the round, not the flow. */
  private async keepReconnecting() {
    const { signal } = this.ended

    for (let attempt = 0; ; attempt += 1) {
      await pause(attempt === 0 ? 0 : Math.min(1_000 * 2 ** (attempt - 1), 30_000), signal)
      const connection = await this.attachAgain().catch(() => undefined)

      if (signal.aborted) return

      if (connection?.over === false) {
        // In the same step as the check, so that a drop from here on starts the next flow.
        this.reconnecting = undefined

        // The last one to attach may have been closed on the way.
        if (!isWebSession(connection.session)) this.setState('caught_up')

        return
      }

      this.setState('degraded')
    }
  }

  private async attachAgain() {
    if (this.connection !== undefined) this.connection.over = true
    this.connection = undefined
    const legacy = [...this.legacySubscriptions]
    const web = [...this.webSubscriptions]
    const presence = [...this.presenceSubscriptions]

    for (const record of legacy) await dispose(record)

    for (const record of web) await this.detachWeb(record)

    for (const record of presence) await dispose(record)
    const connection = await this.connected()

    for (const record of legacy)
      await unlessClosed(record, () => this.attachLegacy(connection, record, legacyInputFromCursor(record)))

    for (const record of web)
      await unlessClosed(record, () => this.attachWeb(connection, record, webInputFromCursor(record)))

    for (const record of presence) await unlessClosed(record, () => this.attachPresence(connection, record))

    return connection
  }

  async replay(input: LiveReplayInput): Promise<readonly LiveEvent[]> {
    const session = await this.ensureLegacySession()
    this.setState('replaying')

    try {
      const events = await session.replay(input)
      this.setState('caught_up')

      return events
    } catch (error) {
      this.setState('degraded')
      throw error
    }
  }

  async subscribe(
    input: LiveSubscribeInput | LiveWebSubscribeInput,
    sink: LiveEventSink,
    intentId = `client-intent-${++this.nextIntentId}`
  ): Promise<ManagedLiveSubscription> {
    const connection = await this.connected()

    if (isWebSession(connection.session)) {
      const webInput: LiveWebSubscribeInput = {
        scope: input.scope,
        ...(input.limit === undefined ? undefined : { limit: input.limit }),
        ...('afterCursor' in input && input.afterCursor !== undefined ? { afterCursor: input.afterCursor } : undefined)
      }

      const record: WebRecord = {
        input: webInput,
        sink,
        connection,
        remote: undefined,
        subscriptionId: undefined,
        closed: false,
        intentId,
        replayComplete: false,
        liveWatermark: false,
        authValid: true,
        queue: [],
        pendingFrames: [],
        missed: false,
        ready: false,
        inflightFrames: 0,
        seenEventIds: new Set(),
        seenEventCursors: new Set(),
        stagedEventIds: new Set(),
        stagedEventCursors: new Set(),
        processing: Promise.resolve(),
        lastSequence: 0,
        lastAcknowledgedCursor: undefined,
        lastAcknowledgedSequence: undefined,
        seenSequences: new Set(),
        maxBufferedEvents: this.options.maxBufferedEvents ?? 500,
        heartbeatTimer: undefined,
        missedHeartbeats: 0,
        heartbeatInFlight: false,
        streamGeneration: 0
      }

      await this.attachFirst(this.attachWeb(connection, record, webInput), () => this.closeWeb(record))
      this.updateWebState()

      return {
        get subscriptionId() {
          return record.subscriptionId ?? ''
        },
        get lastAcknowledgedCursor() {
          return record.lastAcknowledgedCursor
        },
        intentId: record.intentId,
        scope: input.scope,
        close: async () => {
          if (record.closed) return
          await this.closeWeb(record)
          this.updateWebState()
        }
      }
    }

    const legacyInput: LiveSubscribeInput = {
      scope: input.scope,
      ...('fromEventId' in input && input.fromEventId !== undefined ? { fromEventId: input.fromEventId } : undefined),
      ...(input.limit === undefined ? undefined : { limit: input.limit })
    }

    const record: LegacyRecord = {
      input: legacyInput,
      sink,
      remote: undefined,
      subscriptionId: undefined,
      closed: false,
      lastEventId: undefined,
      deliveredEventIds: new Set(),
      queuedEvents: 0,
      deliveries: Promise.resolve(),
      maxBufferedEvents: this.options.maxBufferedEvents ?? 500
    }

    await this.attachFirst(this.attachLegacy(connection, record, legacyInput), () => this.closeLegacy(record))

    return {
      get subscriptionId() {
        return record.subscriptionId ?? ''
      },
      lastAcknowledgedCursor: undefined,
      intentId,
      scope: input.scope,
      close: async () => {
        if (!record.closed) await this.closeLegacy(record)
      }
    }
  }

  async ack(input: LiveAckInput) {
    const session = await this.ensureLegacySession()
    await session.ack(input)

    const record =
      input.subscriptionId === undefined
        ? undefined
        : [...this.legacySubscriptions].find(item => item.subscriptionId === input.subscriptionId)

    if (record) record.lastEventId = input.eventId
  }

  async publishPresence(input: LivePresencePublishInput): Promise<LivePresenceEntry> {
    const { session } = await this.connected()

    if (session.publishPresence === undefined) throw new Error('Live presence publish is unavailable')

    return session.publishPresence(input)
  }

  async subscribePresence(
    input: LivePresenceSubscribeInput,
    sink: LivePresenceSink
  ): Promise<ManagedPresenceSubscription> {
    const connection = await this.connected()

    const record: PresenceRecord = {
      input,
      sink,
      remote: undefined,
      subscriptionId: undefined,
      entries: [],
      closed: false
    }

    await this.attachFirst(this.attachPresence(connection, record), () => this.closePresence(record))

    return {
      get subscriptionId() {
        return record.subscriptionId ?? ''
      },
      get entries() {
        return record.entries
      },
      close: async () => {
        if (!record.closed) await this.closePresence(record)
      }
    }
  }

  async clearPresence(scope?: LiveScope) {
    const { session } = await this.connected()

    if (session.clearPresence !== undefined) await session.clearPresence(scope)
  }

  private setState(state: LiveConnectionState) {
    this.stateValue = state
    this.options.onStateChange?.(state)
  }
  private async ensureLegacySession() {
    const { session } = await this.connected()

    if (isWebSession(session)) throw new Error('Legacy live RPC is unavailable for browser sessions')

    return session
  }

  private async attachFirst(attached: Promise<void>, close: () => Promise<void>) {
    this.attaching.add(close)
    await attached.finally(() => this.attaching.delete(close))
  }

  // An attach either lists its subscription, in the same step as it finds the connection still up, or leaves nothing open.
  private async attachLegacy(connection: LiveConnection, record: LegacyRecord, input: LiveSubscribeInput) {
    const { session } = connection

    if (isWebSession(session)) throw new Error('Legacy live RPC is unavailable for browser sessions')
    this.setState('replaying')

    try {
      const remote = await session.subscribe(
        input,
        trackingSink(record, () => this.setState('degraded'))
      )

      record.remote = remote
      record.subscriptionId = remote.subscriptionId
      assertWanted(connection, !record.closed)
      await deliverInOrder(record, remote.events, events => record.sink.deliverBatch(events))
      assertWanted(connection, !record.closed)
      this.legacySubscriptions.add(record)
      this.setState('caught_up')
    } catch (error) {
      await dispose(record)
      throw error
    }
  }

  private async attachWeb(connection: LiveConnection, record: WebRecord, input: LiveWebSubscribeInput) {
    const { session } = connection

    if (!isWebSession(session)) throw new Error('Framed browser live session is unavailable')
    this.setState('replaying')
    record.connection = connection
    record.streamGeneration += 1
    const streamGeneration = record.streamGeneration
    record.authValid = true
    record.missedHeartbeats = 0
    record.ready = false
    record.pendingFrames = []

    try {
      const remote = await session.subscribeWeb(
        input,
        frameSink(record, this, streamGeneration, error =>
          this.recover(record, streamGeneration, classifyRecovery(error))
        )
      )

      record.remote = remote
      record.subscriptionId = remote.subscriptionId

      assertWanted(connection, streamGeneration === record.streamGeneration)

      for (const frame of [...record.pendingFrames.splice(0), ...remote.frames]) await enqueueFrame(record, frame, this)
      record.ready = true
      // All in one step, so that a frame that comes next lines up behind them.
      await Promise.all(record.pendingFrames.splice(0).map(frame => enqueueFrame(record, frame, this)))
      assertWanted(connection, streamGeneration === record.streamGeneration)
      this.webSubscriptions.add(record)
      this.startHeartbeat(record)
    } catch (error) {
      await this.recover(record, streamGeneration, classifyRecovery(error))
      // It came after the record was closed.
      await dispose(record)
      throw error
    }
  }

  /** Lets go of the stream a record reads and forgets how far it was, so that nothing of it reaches the next one. */
  private async detachWeb(record: WebRecord) {
    record.authValid = false
    record.streamGeneration += 1
    record.replayComplete = false
    record.liveWatermark = false
    record.ready = false
    record.lastSequence = 0
    record.seenSequences.clear()
    record.missedHeartbeats = 0
    record.pendingFrames = []
    record.queue = []
    record.stagedEventIds.clear()
    record.stagedEventCursors.clear()
    record.inflightFrames = 0
    record.processing = Promise.resolve()
    this.stopHeartbeat(record)
    await dispose(record)
  }

  private async recover(record: WebRecord, streamGeneration: number, reason: string) {
    // The stream that failed is not the one it reads any more.
    if (streamGeneration !== record.streamGeneration) return
    await this.detachWeb(record)

    // With its connection gone there is nothing to ask of the owner: the client attaches it again.
    if (record.closed || record.connection.over) return
    this.setState('degraded')

    const context: LiveRecoveryContext = {
      intentId: record.intentId,
      ...(record.subscriptionId === undefined ? undefined : { subscriptionId: record.subscriptionId })
    }

    await this.options.onRecoveryRequired?.(record.input.scope, reason, context)
    await this.options.onResyncRequired?.(record.input.scope, context)
  }
  private updateWebState() {
    if (this.webSubscriptions.size === 0) return
    this.setState(
      [...this.webSubscriptions].every(record => record.replayComplete && record.liveWatermark && record.authValid)
        ? 'caught_up'
        : 'replaying'
    )
  }
  notifyFrameDrained(record: WebRecord, streamGeneration: number) {
    if (streamGeneration !== record.streamGeneration) return

    if (record.inflightFrames === 0) this.updateWebState()
  }
  private startHeartbeat(record: WebRecord) {
    const interval = this.options.heartbeatIntervalMs ?? 5_000
    const timeout = Math.max(1, interval - 1)
    record.heartbeatTimer = setInterval(async () => {
      if (record.closed || !record.remote || record.heartbeatInFlight) return
      record.heartbeatInFlight = true
      const heartbeatGeneration = record.streamGeneration
      let reason = 'heartbeat'
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined

      try {
        const status: LiveSubscriptionStatus = await Promise.race([
          record.remote.status(),
          new Promise<never>((_, reject) => {
            timeoutTimer = setTimeout(() => reject(new Error('heartbeat timeout')), timeout)
          })
        ])

        if (heartbeatGeneration !== record.streamGeneration) return

        if (status.state !== 'active') {
          reason = status.reason
          throw new Error(status.reason)
        }

        record.missedHeartbeats = 0
        record.authValid = true
        this.updateWebState()
      } catch {
        if (heartbeatGeneration !== record.streamGeneration) return
        record.missedHeartbeats += 1

        if (record.missedHeartbeats >= 2) await this.recover(record, heartbeatGeneration, reason)
      } finally {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        record.heartbeatInFlight = false
      }
    }, interval)
  }
  private stopHeartbeat(record: WebRecord) {
    if (record.heartbeatTimer !== undefined) clearInterval(record.heartbeatTimer)
    record.heartbeatTimer = undefined
    record.heartbeatInFlight = false
  }
  private async closeLegacy(record: LegacyRecord) {
    record.closed = true
    this.legacySubscriptions.delete(record)
    await dispose(record)
  }
  private async closeWeb(record: WebRecord) {
    record.closed = true
    this.webSubscriptions.delete(record)
    await this.detachWeb(record)
  }
  private async closePresence(record: PresenceRecord) {
    record.closed = true
    this.presenceSubscriptions.delete(record)
    await dispose(record)
  }
  private async attachPresence(connection: LiveConnection, record: PresenceRecord) {
    const { session } = connection

    if (session.subscribePresence === undefined) throw new Error('Live presence subscribe is unavailable')

    try {
      const remote = await session.subscribePresence(record.input, {
        deliverPresence: message => record.sink.deliverPresence(message)
      })

      record.remote = remote
      record.subscriptionId = remote.subscriptionId
      record.entries = remote.entries
      assertWanted(connection, !record.closed)

      for (const entry of record.entries) await record.sink.deliverPresence({ type: 'upsert', entry })
      assertWanted(connection, !record.closed)
      this.presenceSubscriptions.add(record)
    } catch (error) {
      await dispose(record)
      throw error
    }
  }

  async processFrame(record: WebRecord, frame: LiveWireFrame) {
    const frameGeneration = record.streamGeneration
    const known = 'event' in frame || 'scannedThrough' in frame

    if (
      (known && !isLiveFrame(frame)) ||
      (record.subscriptionId !== undefined && frame.subscriptionId !== record.subscriptionId)
    )
      throw new Error('Malformed live frame')

    if (record.seenSequences.has(frame.sequence)) return

    if (frame.sequence !== record.lastSequence + 1) throw new Error('Live frame sequence gap')
    record.seenSequences.add(frame.sequence)
    boundNumberSet(record.seenSequences, Math.max(record.maxBufferedEvents, 1_000))
    record.lastSequence = frame.sequence

    if (!known) {
      record.missed = true

      return
    }

    if (frame.kind === 'replay_event') {
      if (record.queue.length + record.pendingFrames.length + record.inflightFrames >= record.maxBufferedEvents)
        throw new Error('live subscription backpressure requires resync')

      if (
        !record.seenEventIds.has(frame.event.id) &&
        !record.seenEventCursors.has(frame.event.cursor) &&
        !record.stagedEventIds.has(frame.event.id) &&
        !record.stagedEventCursors.has(frame.event.cursor)
      ) {
        record.stagedEventIds.add(frame.event.id)
        record.stagedEventCursors.add(frame.event.cursor)
        boundSet(record.stagedEventIds, record.maxBufferedEvents)
        boundSet(record.stagedEventCursors, record.maxBufferedEvents)
        record.queue.push(frame)
      }

      return
    }

    if (!record.replayComplete && (frame.kind === 'live_event' || frame.kind === 'live_watermark'))
      throw new Error('live frame arrived before replay completion')

    if (frame.kind === 'replay_complete') {
      const events = record.queue
        .splice(0)
        .filter(item => item.kind === 'replay_event')
        .map(item => item.event)

      const validatedEvents = events.filter(isLiveEvent)

      if (validatedEvents.length !== events.length) throw new Error('Live replay contained an invalid event')
      await record.sink.deliverBatch(validatedEvents)
      await this.readAgainAfterMiss(record, frame)

      if (frameGeneration !== record.streamGeneration) return

      for (const event of events) {
        record.seenEventIds.add(event.id)
        record.seenEventCursors.add(event.cursor)
      }

      boundSet(record.seenEventIds, record.maxBufferedEvents)
      boundSet(record.seenEventCursors, record.maxBufferedEvents)
      record.stagedEventIds.clear()
      record.stagedEventCursors.clear()
      record.replayComplete = true
      await this.ackWeb(record, frame.scannedThrough, frame.sequence, frameGeneration)
    } else if (frame.kind === 'live_event') {
      if (!isLiveEvent(frame.event)) throw new Error('Live stream contained an invalid event')

      if (!record.seenEventIds.has(frame.event.id) && !record.seenEventCursors.has(frame.event.cursor)) {
        await record.sink.deliver(frame.event)

        if (frameGeneration !== record.streamGeneration) return
        record.seenEventIds.add(frame.event.id)
        record.seenEventCursors.add(frame.event.cursor)
        boundSet(record.seenEventIds, record.maxBufferedEvents)
        boundSet(record.seenEventCursors, record.maxBufferedEvents)
      }

      // The live_watermark the server sends right after the event acknowledges it with the same cursor.
    } else {
      record.liveWatermark = true
      await this.readAgainAfterMiss(record, frame)

      if (frameGeneration !== record.streamGeneration) return
      await this.ackWeb(record, frame.scannedThrough, frame.sequence, frameGeneration)
    }

    if (frameGeneration === record.streamGeneration) this.updateWebState()
  }
  /** Comes before the acknowledgement, past which the missed event is never sent again. */
  private async readAgainAfterMiss(record: WebRecord, frame: { readonly readAgain?: true }) {
    if (!record.missed && frame.readAgain === undefined) return
    record.missed = false
    await record.sink.reset?.()
  }
  private async ackWeb(record: WebRecord, cursor: string, sequence: number, streamGeneration: number) {
    const { session } = record.connection

    if (streamGeneration !== record.streamGeneration || !isWebSession(session) || !record.subscriptionId) return

    const input: LiveWebAckInput = {
      scope: record.input.scope,
      subscriptionId: record.subscriptionId,
      cursor,
      frameSequence: sequence
    }

    const result = await session.ackWeb(input)

    if (streamGeneration !== record.streamGeneration) return

    if (
      result.subscriptionId !== record.subscriptionId ||
      result.cursor !== cursor ||
      result.frameSequence !== sequence ||
      !result.acknowledged
    )
      throw new Error('Live acknowledgement mismatch')
    record.lastAcknowledgedCursor = cursor
    record.lastAcknowledgedSequence = sequence
  }
}

function frameSink(
  record: WebRecord,
  client: KitmanLiveClient,
  streamGeneration: number,
  onFailure: <ErrorType>(error: ErrorType) => Promise<void>
): LiveFrameSink {
  return {
    deliverFrame: async frame => {
      if (record.closed || record.streamGeneration !== streamGeneration) return

      try {
        if (!record.ready || record.subscriptionId === undefined) {
          if (record.pendingFrames.length >= record.maxBufferedEvents)
            throw new Error('live subscription setup backpressure requires resync')
          record.pendingFrames.push(frame)

          return
        }

        if (record.inflightFrames >= record.maxBufferedEvents)
          throw new Error('live processing backpressure requires resync')
        await enqueueFrame(record, frame, client)
      } catch (error) {
        await onFailure(error)
        throw error
      }
    }
  }
}

async function enqueueFrame(record: WebRecord, frame: LiveWireFrame, client: KitmanLiveClient) {
  const streamGeneration = record.streamGeneration
  record.inflightFrames += 1
  record.processing = record.processing
    .then(() => client.processFrame(record, frame))
    .finally(() => {
      if (streamGeneration !== record.streamGeneration) return
      record.inflightFrames = Math.max(0, record.inflightFrames - 1)
      client.notifyFrameDrained(record, streamGeneration)
    })
  await record.processing
}

function classifyRecovery<ErrorType>(error: ErrorType) {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()

  if (message.includes('cursor_expired')) return 'cursor_expired'

  if (message.includes('acknowledg')) return 'ack'

  if (message.includes('backpressure') || message.includes('overflow')) return 'backpressure'

  if (message.includes('heartbeat') || message.includes('timeout')) return 'heartbeat'

  return 'protocol'
}

function boundNumberSet(values: Set<number>, limit: number) {
  while (values.size > limit) {
    const oldest = values.values().next().value

    if (oldest === undefined) break
    values.delete(oldest)
  }
}

function boundSet(values: Set<string>, limit: number) {
  while (values.size > limit) {
    const oldest = values.values().next().value

    if (oldest === undefined) break
    values.delete(oldest)
  }
}

function trackingSink(record: LegacyRecord, onFailure: () => void): LiveEventSink {
  const enqueue = async (events: readonly LiveEvent[], deliver: (events: readonly LiveEvent[]) => Promise<void>) => {
    if (record.queuedEvents + events.length > record.maxBufferedEvents) {
      onFailure()
      throw new Error('live subscription backpressure requires resync')
    }

    record.queuedEvents += events.length

    try {
      await deliverInOrder(record, events, deliver)
    } finally {
      record.queuedEvents -= events.length
    }
  }

  return {
    deliver: event => enqueue([event], () => record.sink.deliver(event)),
    deliverBatch: events => enqueue(events, fresh => record.sink.deliverBatch(fresh)),
    ping: input => record.sink.ping(input)
  }
}

/** Delivers what is new once everything before is through. What fails counts as not seen, so that a replay brings it again. */
function deliverInOrder(
  record: LegacyRecord,
  events: readonly LiveEvent[],
  deliver: (events: readonly LiveEvent[]) => Promise<void>
) {
  const delivery = record.deliveries.then(async () => {
    const fresh = events.filter(event => !record.deliveredEventIds.has(event.id))
    const last = fresh.at(-1)

    if (last === undefined) return
    await deliver(fresh)

    for (const event of fresh) record.deliveredEventIds.add(event.id)
    boundSet(record.deliveredEventIds, record.maxBufferedEvents)
    record.lastEventId = last.id
  })

  record.deliveries = delivery.catch(() => {})

  return delivery
}

function isWebSession(session: LiveSession): session is KitmanLiveWebSession {
  return 'subscribeWeb' in session
}

/** Ends an attach whose connection is over, or that nobody waits for any more. */
function assertWanted(connection: LiveConnection, wanted: boolean) {
  if (connection.over) throw new Error('Live connection dropped')

  if (!wanted) throw new Error('Live subscription was closed')
}

/** A subscription that is closed while it attaches again fails only its own attach. */
async function unlessClosed(record: { readonly closed: boolean }, attach: () => Promise<void>) {
  if (record.closed) return
  await attach().catch(error => {
    if (!record.closed) throw error
  })
}

async function dispose(record: { remote: { readonly dispose: () => Promise<void> } | undefined }) {
  const { remote } = record
  record.remote = undefined
  await remote?.dispose().catch(() => {})
}

/** Waits, or until the signal ends the wait. */
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }

    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
  })
}

function legacyInputFromCursor(record: LegacyRecord): LiveSubscribeInput {
  return record.lastEventId === undefined ? record.input : { ...record.input, fromEventId: record.lastEventId }
}

function webInputFromCursor(record: WebRecord): LiveWebSubscribeInput {
  return record.lastAcknowledgedCursor === undefined
    ? record.input
    : { ...record.input, afterCursor: record.lastAcknowledgedCursor }
}
