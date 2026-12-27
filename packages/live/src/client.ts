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
  remoteSink: LiveEventSink | undefined
  remote: LiveSubscription | undefined
  subscriptionId: string | undefined
  closed: boolean
  lastEventId: string | undefined
  readonly deliveredEventIds: Set<string>
  queuedEvents: number
  deliveryChain: Promise<void>
  readonly maxBufferedEvents: number
}

type WebRecord = {
  readonly input: LiveWebSubscribeInput
  readonly sink: LiveEventSink
  frameSink: LiveFrameSink | undefined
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
  remoteSink: LivePresenceSink | undefined
  remote: Awaited<ReturnType<NonNullable<KitmanLiveSession['subscribePresence']>>> | undefined
  subscriptionId: string | undefined
  entries: readonly LivePresenceEntry[]
  closed: boolean
}

export function createKitmanLiveClient(options: KitmanLiveClientOptions) {
  return new KitmanLiveClient(options)
}

export class KitmanLiveClient {
  private session: KitmanLiveSession | KitmanLiveWebSession | undefined
  private connectionPromise: Promise<void> | undefined
  private stateValue: LiveConnectionState = 'disconnected'
  private readonly legacySubscriptions: LegacyRecord[] = []
  private readonly webSubscriptions: WebRecord[] = []
  private readonly presenceSubscriptions: PresenceRecord[] = []
  private nextIntentId = 0
  /** Counts how often its owner let go of it, after which nobody would close a connection that is still being opened. */
  private disconnects = 0

  constructor(private readonly options: KitmanLiveClientOptions) {}

  get state() {
    return this.stateValue
  }

  async connect() {
    if (this.session !== undefined) return

    if (this.connectionPromise !== undefined) return this.connectionPromise
    this.setState('connecting')
    const { disconnects } = this

    const connection = (async () => {
      try {
        const auth = this.options.refreshAuth === undefined ? this.options.auth : await this.options.refreshAuth()
        const session = await this.options.root.authenticate(auth)
        this.session = session
        session.onBroken?.(() => {
          if (this.session === session) this.reconnectAfterDrop(0, disconnects)
        })
        // A framed web session is not caught up until every subscription has passed its gates.
        this.setState(this.isWebSession(this.session) ? 'replaying' : 'caught_up')
      } catch (error) {
        this.setState('degraded')
        throw error
      }
    })()

    this.connectionPromise = connection

    try {
      await connection
    } finally {
      if (this.connectionPromise === connection) this.connectionPromise = undefined
    }
  }

  /** Reconnects after a dropped connection, backing off while the control plane is unreachable. */
  private reconnectAfterDrop(attempt: number, disconnects: number) {
    if (disconnects !== this.disconnects) return
    this.setState('degraded')
    setTimeout(
      () => {
        if (disconnects !== this.disconnects) return
        this.reconnect().catch(() => this.reconnectAfterDrop(attempt + 1, disconnects))
      },
      attempt === 0 ? 0 : Math.min(1_000 * 2 ** (attempt - 1), 30_000)
    )
  }

  async disconnect() {
    this.disconnects += 1

    // A connect under way retries while the API is unreachable; closing the root ends it rather than wait forever.
    if (this.session === undefined && this.connectionPromise !== undefined) this.options.root[Symbol.dispose]?.()
    await this.connectionPromise?.catch(() => {})

    for (const record of this.legacySubscriptions) {
      record.closed = true
      await this.disposeLegacy(record)
    }

    this.legacySubscriptions.length = 0

    for (const record of this.webSubscriptions) {
      record.closed = true
      this.stopHeartbeat(record)
      await this.disposeWeb(record)
    }

    this.webSubscriptions.length = 0

    for (const record of this.presenceSubscriptions) {
      record.closed = true
      await this.disposePresence(record)
    }

    this.presenceSubscriptions.length = 0
    const session = this.session

    if (session && 'clearPresence' in session && session.clearPresence !== undefined)
      await session.clearPresence().catch(() => {})
    this.session = undefined
    this.setState('disconnected')
  }

  async reconnect() {
    const { disconnects } = this
    const legacy = this.legacySubscriptions.filter(record => !record.closed)
    const web = this.webSubscriptions.filter(record => !record.closed)
    const presence = this.presenceSubscriptions.filter(record => !record.closed)

    for (const record of legacy) await this.disposeLegacy(record)

    for (const record of web) {
      this.stopHeartbeat(record)
      await this.disposeWeb(record)
      record.remote = undefined
      record.subscriptionId = undefined
      record.replayComplete = false
      record.liveWatermark = false
      record.lastSequence = 0
      record.seenSequences.clear()
    }

    for (const record of presence) await this.disposePresence(record)

    if (disconnects !== this.disconnects) return
    this.session = undefined
    await this.connect()

    // Attaching connects where there is no session, which a record closed meanwhile no longer wants.
    for (const record of legacy) if (!record.closed) await this.attachLegacy(record, legacyInputFromCursor(record))

    for (const record of web) if (!record.closed) await this.attachWeb(record, webInputFromCursor(record))

    for (const record of presence) if (!record.closed) await this.attachPresence(record)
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
    const session = await this.ensureSession()

    if (this.isWebSession(session)) {
      const webInput: LiveWebSubscribeInput = {
        scope: input.scope,
        ...(input.limit === undefined ? undefined : { limit: input.limit }),
        ...('afterCursor' in input && input.afterCursor !== undefined ? { afterCursor: input.afterCursor } : undefined)
      }

      const record: WebRecord = {
        input: webInput,
        sink,
        frameSink: undefined,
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

      await this.attachWeb(record, webInput)
      this.webSubscriptions.push(record)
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
          record.closed = true
          const index = this.webSubscriptions.indexOf(record)

          if (index >= 0) this.webSubscriptions.splice(index, 1)
          this.stopHeartbeat(record)
          await this.disposeWeb(record)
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
      remoteSink: undefined,
      remote: undefined,
      subscriptionId: undefined,
      closed: false,
      lastEventId: undefined,
      deliveredEventIds: new Set(),
      queuedEvents: 0,
      deliveryChain: Promise.resolve(),
      maxBufferedEvents: this.options.maxBufferedEvents ?? 500
    }

    await this.attachLegacy(record, legacyInput)
    this.legacySubscriptions.push(record)

    return {
      get subscriptionId() {
        return record.subscriptionId ?? ''
      },
      lastAcknowledgedCursor: undefined,
      intentId,
      scope: input.scope,
      close: async () => {
        if (record.closed) return
        record.closed = true
        const index = this.legacySubscriptions.indexOf(record)

        if (index >= 0) this.legacySubscriptions.splice(index, 1)
        await this.disposeLegacy(record)
      }
    }
  }

  async ack(input: LiveAckInput) {
    const session = await this.ensureLegacySession()
    await session.ack(input)

    const record =
      input.subscriptionId === undefined
        ? undefined
        : this.legacySubscriptions.find(item => item.subscriptionId === input.subscriptionId)

    if (record) record.lastEventId = input.eventId
  }

  async publishPresence(input: LivePresencePublishInput): Promise<LivePresenceEntry> {
    const session = await this.ensureSession()

    if (session.publishPresence === undefined) throw new Error('Live presence publish is unavailable')

    return session.publishPresence(input)
  }

  async subscribePresence(
    input: LivePresenceSubscribeInput,
    sink: LivePresenceSink
  ): Promise<ManagedPresenceSubscription> {
    await this.ensureSession()

    const record: PresenceRecord = {
      input,
      sink,
      remoteSink: undefined,
      remote: undefined,
      subscriptionId: undefined,
      entries: [],
      closed: false
    }

    await this.attachPresence(record)
    this.presenceSubscriptions.push(record)

    return {
      get subscriptionId() {
        return record.subscriptionId ?? ''
      },
      get entries() {
        return record.entries
      },
      close: async () => {
        if (record.closed) return
        record.closed = true
        const index = this.presenceSubscriptions.indexOf(record)

        if (index >= 0) this.presenceSubscriptions.splice(index, 1)
        await this.disposePresence(record)
      }
    }
  }

  async clearPresence(scope?: LiveScope) {
    const session = await this.ensureSession()

    if (session.clearPresence !== undefined) await session.clearPresence(scope)
  }

  private setState(state: LiveConnectionState) {
    this.stateValue = state
    this.options.onStateChange?.(state)
  }
  private isWebSession(session: KitmanLiveSession | KitmanLiveWebSession): session is KitmanLiveWebSession {
    return 'subscribeWeb' in session
  }
  private async ensureSession() {
    if (!this.session) await this.connect()

    if (!this.session) throw new Error('Live session is unavailable')

    return this.session
  }
  private async ensureLegacySession() {
    const session = await this.ensureSession()

    if (this.isWebSession(session)) throw new Error('Legacy live RPC is unavailable for browser sessions')

    return session
  }
  private async ensureSessionAsLegacy() {
    return this.ensureLegacySession()
  }

  private async attachLegacy(record: LegacyRecord, input: LiveSubscribeInput) {
    const session = await this.ensureLegacySession()
    this.setState('replaying')
    const remoteSink = trackingSink(record, () => this.setState('degraded'))
    record.remoteSink = remoteSink
    const remote = await session.subscribe(input, remoteSink)
    record.remote = remote
    record.subscriptionId = remote.subscriptionId
    await deliverLegacyReplay(record, remote.events)
    this.setState('caught_up')
  }

  private async attachWeb(record: WebRecord, input: LiveWebSubscribeInput) {
    const session = await this.ensureSession()

    if (!this.isWebSession(session)) throw new Error('Framed browser live session is unavailable')
    this.setState('replaying')
    record.streamGeneration += 1
    const streamGeneration = record.streamGeneration
    record.authValid = true
    record.missedHeartbeats = 0
    record.ready = false
    record.pendingFrames = []

    try {
      const exportedFrameSink = frameSink(record, this, streamGeneration, error =>
        this.recover(record, classifyRecovery(error))
      )

      record.frameSink = exportedFrameSink
      const remote = await session.subscribeWeb(input, exportedFrameSink)
      record.remote = remote
      record.subscriptionId = remote.subscriptionId

      // Closed while it subscribed, when there was nothing to dispose yet.
      if (record.closed) return await this.disposeWeb(record)
      const pendingFrames = record.pendingFrames.splice(0)
      const replayFrames = remote.frames

      for (const frame of [...pendingFrames, ...replayFrames]) await enqueueFrame(record, frame, this)
      await record.processing
      record.ready = true

      for (const frame of record.pendingFrames.splice(0)) await enqueueFrame(record, frame, this)

      if (!record.closed) this.startHeartbeat(record)
    } catch (error) {
      await this.recover(record, classifyRecovery(error))
      throw error
    }
  }

  private async recover(record: WebRecord, reason = 'recovery_required') {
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
    const remote = record.remote
    record.remote = undefined

    try {
      await remote?.dispose().catch(() => {})
    } finally {
      record.frameSink = undefined
    }

    if (record.closed) return
    this.setState('degraded')

    const context: LiveRecoveryContext = {
      intentId: record.intentId,
      ...(record.subscriptionId === undefined ? undefined : { subscriptionId: record.subscriptionId })
    }

    await this.options.onRecoveryRequired?.(record.input.scope, reason, context)
    await this.options.onResyncRequired?.(record.input.scope, context)
  }
  private updateWebState() {
    if (this.webSubscriptions.length === 0) return
    this.setState(
      this.webSubscriptions.every(record => record.replayComplete && record.liveWatermark && record.authValid)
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

        if (record.missedHeartbeats >= 2) await this.recover(record, reason)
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
  private async disposeLegacy(record: LegacyRecord) {
    const remote = record.remote
    record.remote = undefined

    try {
      if (remote) await remote.dispose().catch(() => {})
    } finally {
      record.remoteSink = undefined
    }
  }
  private async disposeWeb(record: WebRecord) {
    const remote = record.remote
    record.remote = undefined

    try {
      if (remote) await remote.dispose().catch(() => {})
    } finally {
      record.frameSink = undefined
    }
  }
  private async attachPresence(record: PresenceRecord) {
    const session = await this.ensureSession()

    if (session.subscribePresence === undefined) throw new Error('Live presence subscribe is unavailable')
    const remoteSink: LivePresenceSink = { deliverPresence: message => record.sink.deliverPresence(message) }
    record.remoteSink = remoteSink
    const remote = await session.subscribePresence(record.input, remoteSink)
    record.remote = remote
    record.subscriptionId = remote.subscriptionId
    record.entries = remote.entries

    for (const entry of record.entries) await record.sink.deliverPresence({ type: 'upsert', entry })
  }
  private async disposePresence(record: PresenceRecord) {
    const remote = record.remote
    record.remote = undefined

    try {
      if (remote) await remote.dispose().catch(() => {})
    } finally {
      record.remoteSink = undefined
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
    if (streamGeneration !== record.streamGeneration) return
    const session = await this.ensureSession()

    if (!this.isWebSession(session) || !record.subscriptionId) return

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
  const enqueue = (events: readonly LiveEvent[]) => {
    const fresh = events.filter(event => {
      if (record.deliveredEventIds.has(event.id)) return false
      record.deliveredEventIds.add(event.id)
      boundSet(record.deliveredEventIds, record.maxBufferedEvents)

      return true
    })

    if (!fresh.length) return record.deliveryChain
    record.queuedEvents += fresh.length

    if (record.queuedEvents > record.maxBufferedEvents) {
      onFailure()

      return Promise.reject(new Error('live subscription backpressure requires resync'))
    }

    record.deliveryChain = record.deliveryChain.then(async () => {
      try {
        if (fresh.length === 1) {
          const [event] = fresh

          if (event === undefined) throw new Error('Live delivery queue lost its only event')
          await record.sink.deliver(event)
        } else await record.sink.deliverBatch(fresh)
        record.lastEventId = fresh.at(-1)?.id
      } finally {
        record.queuedEvents -= fresh.length
      }
    })

    return record.deliveryChain
  }

  return {
    deliver: event => enqueue([event]),
    deliverBatch: events => enqueue(events),
    ping: input => record.sink.ping(input)
  }
}

async function deliverLegacyReplay(record: LegacyRecord, events: readonly LiveEvent[]) {
  const fresh = events.filter(event => !record.deliveredEventIds.has(event.id))
  fresh.forEach(event => {
    record.deliveredEventIds.add(event.id)
    boundSet(record.deliveredEventIds, record.maxBufferedEvents)
  })

  if (fresh.length) {
    await record.sink.deliverBatch(fresh)
    record.lastEventId = fresh.at(-1)?.id
  }
}

function legacyInputFromCursor(record: LegacyRecord): LiveSubscribeInput {
  return record.lastEventId === undefined ? record.input : { ...record.input, fromEventId: record.lastEventId }
}

function webInputFromCursor(record: WebRecord): LiveWebSubscribeInput {
  return record.lastAcknowledgedCursor === undefined
    ? record.input
    : { ...record.input, afterCursor: record.lastAcknowledgedCursor }
}
