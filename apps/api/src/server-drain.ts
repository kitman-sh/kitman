import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import { closeActiveWebSockets } from './live/rpc-websocket'

/** The part of Bun's server a drain uses. */
export interface DrainableServer {
  readonly pendingRequests: number
  readonly stop: (closeActiveConnections?: boolean) => Promise<void>
}

/**
 * Stops taking connections, closes active WebSockets cleanly with `1001 Going Away` so clients reconnect
 * immediately, waits up to `timeout` for HTTP requests in flight, then closes what is left.
 */
export const drainServer = (
  server: DrainableServer,
  timeout: Duration.Input,
  closeWebSockets: () => void = () => closeActiveWebSockets(1001, 'Going Away')
) =>
  Effect.sync(() => {
    void server.stop()
    closeWebSockets()
  }).pipe(
    Effect.andThen(Effect.sleep('20 millis').pipe(Effect.repeat({ until: () => server.pendingRequests === 0 }))),
    Effect.timeoutOption(timeout),
    Effect.andThen(Effect.promise(() => server.stop(true)))
  )
