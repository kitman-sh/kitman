import * as Effect from 'effect/Effect'
import { createKitmanLiveClient } from '@kitman/live'
import { connectKitmanLiveRoot } from '@kitman/live/rpc/live-client'
import { createTuiLiveAdapter, type TuiLiveAdapter, type TuiLiveConnectInput } from './live-adapter'

type DefaultTuiLiveAdapterInput = TuiLiveConnectInput & {
  readonly apiUrl: string
  readonly token: string
  readonly clientInstanceId?: string
}

export function createDefaultTuiLiveAdapter(input: DefaultTuiLiveAdapterInput): TuiLiveAdapter {
  const root = connectKitmanLiveRoot(liveWebSocketUrl(input.apiUrl))

  const adapter = createTuiLiveAdapter({
    client: createKitmanLiveClient({
      root,
      auth: {
        token: input.token,
        workspaceId: input.workspaceId,
        clientKind: 'tui',
        ...(input.clientInstanceId === undefined ? undefined : { clientInstanceId: input.clientInstanceId })
      }
    }),
    onStateChange: input.onStateChange,
    onEvents: input.onEvents
  })

  return {
    state: () => adapter.state(),
    snapshot: () => adapter.snapshot(),
    sync: syncInput => adapter.sync(syncInput),
    dispose: adapter.dispose.pipe(Effect.ensuring(Effect.sync(() => root[Symbol.dispose]())))
  }
}

export function liveWebSocketUrl(apiUrl: string) {
  const url = new URL('/v1/live', apiUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

  return url.toString()
}
