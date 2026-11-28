import * as RuntimeType from '@kitman/core/runtime-type'
import type {
  LiveAckInput,
  LiveEvent,
  LivePresenceEntry,
  LivePresencePublishInput,
  LivePresenceSubscribeInput,
  LiveReplayInput,
  LiveSubscribeInput,
  LiveAnySubscribeInput,
  LiveTokenCreateResult,
  LiveScope,
  LiveCursor
} from '@kitman/core'
import {
  createKitmanLiveClient,
  type KitmanLiveClient,
  type KitmanLiveRoot,
  type KitmanLiveWebRoot,
  type LiveConnectionState,
  type LiveEventSink,
  type LivePresenceSink,
  type ManagedLiveSubscription,
  type ManagedPresenceSubscription
} from '@kitman/live'
import type { Ref } from 'vue'
import { computed, readonly, ref } from 'vue'

export type KitmanLiveTokenRequest = {
  readonly workspaceId: string
  readonly clientInstanceId?: string
}

export type SnapshotInstallation = {
  readonly intentId: string
  readonly scope: LiveScope
  readonly cursor: LiveCursor
  readonly installed: true
}

export type KitmanLiveRuntimeOptions = {
  readonly apiBaseUrl: string
  readonly fetchToken: (input: KitmanLiveTokenRequest) => Promise<LiveTokenCreateResult>
  readonly createRoot: (url: string) => DisposableKitmanLiveRoot
  readonly createClient?: typeof createKitmanLiveClient
  readonly onSnapshotRequired?: (
    scope: LiveScope,
    intentId: string,
    reason: string
  ) => SnapshotInstallation | Promise<SnapshotInstallation>
}

export type DisposableKitmanLiveRoot = (KitmanLiveRoot | KitmanLiveWebRoot) & {
  readonly [Symbol.dispose]?: () => void
}

export type KitmanLiveRuntime = {
  readonly state: Readonly<Ref<LiveConnectionState>>
  readonly workspaceId: Readonly<Ref<string>>
  readonly clientInstanceId: Readonly<Ref<string>>
  readonly errorMessage: Readonly<Ref<string>>
  readonly isConnected: Readonly<Ref<boolean>>
  readonly isTransportReady: Readonly<Ref<boolean>>
  readonly isAvailable?: Readonly<Ref<boolean>>
  readonly connect: (input: KitmanLiveTokenRequest) => Promise<void>
  readonly disconnect: () => Promise<void>
  readonly subscribe: (input: LiveSubscribeInput, sink: LiveEventSink) => Promise<ManagedLiveSubscription>
  readonly replay: (input: LiveReplayInput) => Promise<readonly LiveEvent[]>
  readonly ack: (input: LiveAckInput) => Promise<void>
  readonly publishPresence: (input: LivePresencePublishInput) => Promise<LivePresenceEntry>
  readonly clearPresence: (scope?: LiveScope) => Promise<void>
  readonly subscribePresence: (
    input: LivePresenceSubscribeInput,
    sink: LivePresenceSink
  ) => Promise<ManagedPresenceSubscription>
}

type ActiveConnection = {
  readonly root: DisposableKitmanLiveRoot
  readonly client: KitmanLiveClient
}

type SubscriptionIntent = {
  readonly input: LiveAnySubscribeInput
  readonly sink: LiveEventSink
  readonly intentId: string
  active: ManagedLiveSubscription | undefined
  resumeCursor: LiveCursor | undefined
  resetCursor: boolean
  closed: boolean
}

export function createKitmanLiveRuntime(options: KitmanLiveRuntimeOptions): KitmanLiveRuntime {
  const state = ref<LiveConnectionState>('disconnected')
  const workspaceId = ref('')
  const clientInstanceId = ref('')
  const errorMessage = ref('')
  const activeRevision = ref(0)
  const transportReady = ref(false)
  const isConnected = computed(() => state.value === 'caught_up')

  const isTransportReady = computed(() => {
    void activeRevision.value

    return transportReady.value && active !== undefined && state.value !== 'disconnected' && state.value !== 'degraded'
  })

  let active: ActiveConnection | undefined
  let generation = 0
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryAttempt = 0
  let nextIntentId = 0
  let subscriptionIntents: SubscriptionIntent[] = []
  const pendingResumeCursors = new Map<string, LiveCursor>()
  /** Scopes whose cursor expired; their next subscription starts from the head and is told so. */
  const pendingResets = new Set<string>()
  let pendingConnect: { readonly id: symbol; readonly workspaceId: string; readonly promise: Promise<void> } | undefined

  async function disconnect() {
    generation += 1

    if (refreshTimer !== undefined) clearTimeout(refreshTimer)

    if (retryTimer !== undefined) clearTimeout(retryTimer)
    refreshTimer = undefined
    retryTimer = undefined
    retryAttempt = 0
    await closeActive()
    subscriptionIntents = []
    pendingResumeCursors.clear()
    pendingResets.clear()
    state.value = 'disconnected'
    errorMessage.value = ''
  }

  async function publishPresence(input: LivePresencePublishInput) {
    if (active === undefined) throw new Error('Live connection is unavailable')

    return await active.client.publishPresence(input)
  }

  async function clearPresence(scope?: LiveScope) {
    if (active === undefined) return
    await active.client.clearPresence(scope)
  }

  async function subscribe(input: LiveSubscribeInput, sink: LiveEventSink) {
    if (active === undefined) throw new Error('Live connection is unavailable')
    const scopeKey = scopeIdentity(input.scope)
    const pendingResumeCursor = pendingResumeCursors.get(scopeKey)

    const subscribeInput =
      pendingResumeCursor === undefined || ('afterCursor' in input && input.afterCursor !== undefined)
        ? input
        : { ...input, afterCursor: pendingResumeCursor }

    const intent: SubscriptionIntent = {
      intentId: `intent-${++nextIntentId}`,
      input: subscribeInput,
      sink,
      active: undefined,
      resumeCursor: undefined,
      resetCursor: false,
      closed: false
    }

    subscriptionIntents.push(intent)

    try {
      intent.active = await active.client.subscribe(subscribeInput, sink, intent.intentId)
      pendingResumeCursors.delete(scopeKey)

      if (pendingResets.delete(scopeKey)) await sink.reset?.()
    } catch (error) {
      if (intent.resetCursor) {
        pendingResumeCursors.delete(scopeKey)
        pendingResets.add(scopeKey)
      } else if (intent.resumeCursor !== undefined) pendingResumeCursors.set(scopeKey, intent.resumeCursor)
      intent.closed = true
      subscriptionIntents = subscriptionIntents.filter(item => item !== intent)
      scheduleRetry(
        { workspaceId: input.scope.workspaceId, clientInstanceId: clientInstanceId.value || undefined },
        generation
      )
      throw error
    }

    return {
      get subscriptionId() {
        return intent.active?.subscriptionId ?? ''
      },
      get lastAcknowledgedCursor() {
        return intent.active?.lastAcknowledgedCursor
      },
      intentId: intent.intentId,
      scope: input.scope,
      close: async () => {
        if (intent.closed) return
        const acknowledgedCursor = intent.active?.lastAcknowledgedCursor

        if (acknowledgedCursor !== undefined) pendingResumeCursors.set(scopeKey, acknowledgedCursor)
        intent.closed = true
        subscriptionIntents = subscriptionIntents.filter(item => item !== intent)
        await intent.active?.close()
      }
    }
  }

  async function replay(input: LiveReplayInput) {
    if (active === undefined) throw new Error('Live connection is unavailable')

    return await active.client.replay(input)
  }

  async function ack(input: LiveAckInput) {
    if (active === undefined) throw new Error('Live connection is unavailable')

    await active.client.ack(input)
  }

  async function subscribePresence(input: LivePresenceSubscribeInput, sink: LivePresenceSink) {
    if (active === undefined) throw new Error('Live connection is unavailable')

    return await active.client.subscribePresence(input, sink)
  }

  async function closeActive() {
    const connection = active
    active = undefined
    transportReady.value = false
    activeRevision.value += 1

    if (refreshTimer !== undefined) clearTimeout(refreshTimer)
    refreshTimer = undefined

    if (connection !== undefined) {
      try {
        await connection.client.disconnect()
      } finally {
        disposeRoot(connection.root)
      }
    }
  }

  function connect(input: KitmanLiveTokenRequest) {
    return startConnect(input, false)
  }

  function startConnect(input: KitmanLiveTokenRequest, force: boolean): Promise<void> {
    if (
      !force &&
      input.workspaceId !== '' &&
      workspaceId.value === input.workspaceId &&
      active !== undefined &&
      transportReady.value &&
      state.value !== 'degraded'
    )
      return Promise.resolve()

    if (pendingConnect?.workspaceId === input.workspaceId) return pendingConnect.promise

    const connectId = Symbol('live-connect')

    const promise = (async () => {
      try {
        await connectAttempt(input)
      } finally {
        if (pendingConnect?.id === connectId) pendingConnect = undefined
      }
    })()

    pendingConnect = { id: connectId, workspaceId: input.workspaceId, promise }

    return promise
  }

  async function connectAttempt(input: KitmanLiveTokenRequest) {
    if (!input.workspaceId) {
      await disconnect()

      return
    }

    generation += 1
    const connectGeneration = generation
    const scopeChanged = workspaceId.value !== '' && workspaceId.value !== input.workspaceId

    if (scopeChanged) subscriptionIntents = []
    await closeActive()

    if (connectGeneration !== generation) return

    state.value = 'connecting'
    workspaceId.value = input.workspaceId
    errorMessage.value = ''

    try {
      const tokenValue: unknown = await options.fetchToken(input)

      if (connectGeneration !== generation) return

      if (!isStrictLiveToken(tokenValue)) throw new Error('Invalid live token response')
      const token = tokenValue

      if (token.clientKind !== 'web') throw new Error('Live token client kind mismatch')

      if (token.workspaceId !== input.workspaceId) throw new Error('Live token workspace mismatch')

      if (input.clientInstanceId !== undefined && token.clientInstanceId !== input.clientInstanceId)
        throw new Error('Live token client instance mismatch')
      const expiresAt = Date.parse(token.expiresAt)

      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error('Live token is expired')

      const root = options.createRoot(liveWebSocketUrl(options.apiBaseUrl))

      const client = (options.createClient ?? createKitmanLiveClient)({
        root,
        onStateChange: nextState => {
          if (connectGeneration === generation) state.value = nextState
        },
        onRecoveryRequired: (scope, reason, context) =>
          recoverConnection(connectGeneration, scope, reason, context.intentId),
        auth: {
          token: token.token,
          workspaceId: token.workspaceId,
          clientKind: 'web',
          clientInstanceId: token.clientInstanceId
        }
      })

      active = { root, client }
      activeRevision.value += 1
      clientInstanceId.value = token.clientInstanceId

      if (Number.isFinite(expiresAt)) {
        const refreshIn = Math.max(0, expiresAt - Date.now() - 5_000)
        refreshTimer = setTimeout(() => {
          void startConnect(input, true).catch(() => {})
        }, refreshIn)
      }

      await client.connect()

      if (connectGeneration !== generation) {
        await disposeStaleConnection(root, client)

        return
      }

      for (const intent of subscriptionIntents) {
        if (intent.closed || connectGeneration !== generation) continue
        const cursor = intent.resetCursor ? undefined : (intent.resumeCursor ?? intent.active?.lastAcknowledgedCursor)
        intent.active = await client.subscribe(
          cursor === undefined ? intent.input : { ...intent.input, afterCursor: cursor },
          intent.sink,
          intent.intentId
        )
        intent.resumeCursor = undefined

        if (intent.resetCursor) await intent.sink.reset?.()
        intent.resetCursor = false
      }

      transportReady.value = true
      state.value = client.state
      retryAttempt = 0
    } catch (error) {
      if (connectGeneration !== generation) return

      errorMessage.value = error instanceof Error ? error.message : 'Live connection failed'
      await disconnectActiveAfterFailure()
      state.value = 'degraded'
      scheduleRetry(input, connectGeneration)
      throw error
    }
  }

  async function recoverConnection(connectGeneration: number, scope: LiveScope, reason: string, intentId: string) {
    if (connectGeneration !== generation) return
    generation += 1
    const recoveryGeneration = generation
    state.value = 'degraded'
    errorMessage.value = `Live recovery required: ${reason}`

    if (reason === 'cursor_expired') {
      try {
        const intent = subscriptionIntents.find(
          item => !item.closed && item.intentId === intentId && scopeIdentity(item.input.scope) === scopeIdentity(scope)
        )

        if (intent === undefined) throw new Error('snapshot required')

        if (options.onSnapshotRequired === undefined) {
          // Surface coordinators withdraw freshness, reconnect from the retained
          // stream head, and install a current canonical snapshot before applying
          // held frames.
          intent.resumeCursor = undefined
          intent.resetCursor = true
        } else {
          const installation = await options.onSnapshotRequired(scope, intent.intentId, reason)

          if (!isValidSnapshotInstallation(installation, intent)) throw new Error('invalid snapshot installation')
          intent.resumeCursor = installation.cursor
          intent.resetCursor = false
        }

        await closeActive()

        if (recoveryGeneration === generation)
          scheduleRetry(
            { workspaceId: workspaceId.value, clientInstanceId: clientInstanceId.value || undefined },
            recoveryGeneration
          )
      } catch (error) {
        errorMessage.value = error instanceof Error ? error.message : 'Live snapshot recovery required'
        await closeActive()
      }

      return
    }

    await closeActive()

    if (recoveryGeneration !== generation) return
    const retryInput = { workspaceId: workspaceId.value, clientInstanceId: clientInstanceId.value || undefined }
    scheduleRetry(retryInput, recoveryGeneration)
  }

  function scheduleRetry(input: KitmanLiveTokenRequest, expectedGeneration: number) {
    if (expectedGeneration !== generation) return

    if (retryTimer !== undefined) return
    const delay = Math.min(10_000, 250 * 2 ** Math.min(retryAttempt, 5))
    retryAttempt += 1
    retryTimer = setTimeout(() => {
      retryTimer = undefined

      if (expectedGeneration !== generation) return
      void startConnect(input, false).catch(() => {})
    }, delay)
  }

  async function disposeStaleConnection(root: DisposableKitmanLiveRoot, client: KitmanLiveClient) {
    if (active?.root === root) {
      active = undefined
      activeRevision.value += 1
    }

    try {
      await client.disconnect()
    } finally {
      disposeRoot(root)
    }
  }

  async function disconnectActiveAfterFailure() {
    const connection = active
    active = undefined
    transportReady.value = false
    activeRevision.value += 1

    if (refreshTimer !== undefined) clearTimeout(refreshTimer)
    refreshTimer = undefined

    if (connection === undefined) return

    try {
      await connection.client.disconnect()
    } finally {
      disposeRoot(connection.root)
    }
  }

  return {
    state: readonly(state),
    workspaceId: readonly(workspaceId),
    clientInstanceId: readonly(clientInstanceId),
    errorMessage: readonly(errorMessage),
    isConnected,
    isTransportReady,
    isAvailable: computed(() => true),
    connect,
    disconnect,
    subscribe,
    replay,
    ack,
    publishPresence,
    clearPresence,
    subscribePresence
  }
}

function disposeRoot(root: DisposableKitmanLiveRoot) {
  try {
    root[Symbol.dispose]?.()
  } catch {
    // The transport may already be closed after a failed setup.
  }
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

function scopeIdentity(scope: LiveScope) {
  return JSON.stringify(scope)
}

function isValidSnapshotInstallation<ValueType>(
  value: ValueType,
  intent: SubscriptionIntent
): value is ValueType & SnapshotInstallation {
  if (value === null || !RuntimeType.isObject(value)) return false

  return (
    'intentId' in value &&
    value.intentId === intent.intentId &&
    'installed' in value &&
    value.installed === true &&
    'cursor' in value &&
    RuntimeType.isString(value.cursor) &&
    value.cursor.length > 0 &&
    'scope' in value &&
    value.scope !== undefined &&
    JSON.stringify(value.scope) === scopeIdentity(intent.input.scope)
  )
}

function isStrictLiveToken<ValueType>(value: ValueType): value is ValueType & LiveTokenCreateResult {
  if (value === null || !RuntimeType.isObject(value) || Array.isArray(value)) return false

  if (Object.keys(value).sort().join(',') !== 'clientInstanceId,clientKind,expiresAt,token,workspaceId') return false

  return (
    'clientKind' in value &&
    value.clientKind === 'web' &&
    'token' in value &&
    RuntimeType.isString(value.token) &&
    value.token.length > 0 &&
    'workspaceId' in value &&
    RuntimeType.isString(value.workspaceId) &&
    value.workspaceId.length > 0 &&
    'clientInstanceId' in value &&
    RuntimeType.isString(value.clientInstanceId) &&
    value.clientInstanceId.length > 0 &&
    'expiresAt' in value &&
    RuntimeType.isString(value.expiresAt) &&
    RFC3339.test(value.expiresAt) &&
    Number.isFinite(Date.parse(value.expiresAt))
  )
}

export function liveWebSocketUrl(apiBaseUrl: string) {
  const url = new URL('/v1/live', apiBaseUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

  return url.toString()
}
