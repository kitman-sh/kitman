import { KitmanAgentCapabilityNames, type LiveEvent, type LiveSubscribeInput } from '@kitman/core'
import {
  createKitmanLiveClient,
  type LiveConnectionState,
  type LiveEventSink,
  type ManagedLiveSubscription
} from '@kitman/live'
import { connectKitmanLiveRoot } from '@kitman/live/rpc/live-client'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { createAgentAuthBearerToken } from './agent-auth-client'
import type { LoadedMcpConfig } from './config'

export class McpLiveBridgeError extends Data.TaggedError('McpLiveBridgeError')<{ readonly message: string }> {}

export type McpLiveClient = {
  readonly state: LiveConnectionState
  readonly connect: Effect.Effect<void, McpLiveBridgeError>
  readonly subscribe?: (
    input: LiveSubscribeInput,
    sink: LiveEventSink
  ) => Effect.Effect<ManagedLiveSubscription, McpLiveBridgeError>
  readonly disconnect: Effect.Effect<void>
}

export type McpLiveBridgeHandle = {
  readonly state: () => LiveConnectionState
  readonly subscribeTeam: (teamId: string) => Effect.Effect<void, McpLiveBridgeError>
  readonly close: Effect.Effect<void>
}

type StartMcpLiveBridgeOptions = {
  readonly client?: McpLiveClient
  readonly onEvent?: (event: LiveEvent) => Effect.Effect<void>
}

export const startMcpLiveBridge = Effect.fn('startMcpLiveBridge')(function* (
  config: LoadedMcpConfig,
  options: StartMcpLiveBridgeOptions = {}
) {
  const client = options.client ?? (yield* createDefaultMcpLiveClient(config))
  const subscriptions = new Map<string, Effect.Effect<ManagedLiveSubscription, McpLiveBridgeError>>()
  yield* client.connect.pipe(Effect.onError(() => client.disconnect))

  const subscribeTeam = (teamId: string) =>
    Effect.gen(function* () {
      const onEvent = options.onEvent

      if (onEvent === undefined || client.subscribe === undefined || config.workspaceId === undefined) return

      const existing = subscriptions.get(teamId)

      if (existing !== undefined) {
        yield* existing

        return
      }

      const subscription = yield* Effect.cached(
        client
          .subscribe({ scope: { kind: 'team', workspaceId: config.workspaceId, teamId } }, liveEventSink(onEvent))
          .pipe(Effect.tapError(() => Effect.sync(() => subscriptions.delete(teamId))))
      )

      subscriptions.set(teamId, subscription)
      yield* subscription
    })

  const close = Effect.forEach(
    subscriptions.values(),
    subscription =>
      subscription.pipe(
        Effect.flatMap(managed => Effect.promise(() => managed.close())),
        Effect.ignore
      ),
    { discard: true }
  ).pipe(Effect.ensuring(client.disconnect))

  return { state: () => client.state, subscribeTeam, close } satisfies McpLiveBridgeHandle
})

const createDefaultMcpLiveClient = Effect.fnUntraced(function* (config: LoadedMcpConfig) {
  const token = yield* createAgentAuthBearerToken({
    credential: config.credential,
    audience: liveHttpAudience(config.apiUrl),
    capabilities: KitmanAgentCapabilityNames
  })

  const root = connectKitmanLiveRoot(liveWebSocketUrl(config.apiUrl))

  const client = createKitmanLiveClient({
    root,
    auth: {
      token,
      ...(config.workspaceId === undefined ? undefined : { workspaceId: config.workspaceId }),
      clientKind: 'mcp_bridge',
      clientInstanceId: config.credentialName
    }
  })

  return {
    get state() {
      return client.state
    },
    connect: Effect.tryPromise({
      try: () => client.connect(),
      catch: error =>
        new McpLiveBridgeError({
          message: `Kitman live connection failed: ${error instanceof Error ? error.message : 'unknown error'}`
        })
    }),
    subscribe: (input, sink) =>
      Effect.tryPromise({
        try: () => client.subscribe(input, sink),
        catch: error =>
          new McpLiveBridgeError({
            message: `Kitman live subscription failed: ${error instanceof Error ? error.message : 'unknown error'}`
          })
      }),
    disconnect: Effect.promise(() => client.disconnect()).pipe(
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => root[Symbol.dispose]()))
    )
  } satisfies McpLiveClient
})

function liveEventSink(onEvent: (event: LiveEvent) => Effect.Effect<void>): LiveEventSink {
  return {
    deliver: event => Effect.runPromise(onEvent(event)),
    deliverBatch: events => Effect.runPromise(Effect.forEach(events, onEvent, { discard: true })),
    ping: () => Promise.resolve()
  }
}

export function liveWebSocketUrl(apiUrl: string) {
  const url = new URL('/v1/live', apiUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

  return url.toString()
}

// Agent Auth accepts only the API origin as the audience, not the live path.
function liveHttpAudience(apiUrl: string) {
  return new URL(apiUrl).origin
}
