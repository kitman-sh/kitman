import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'

/** The part of Bun's server a drain uses. */
export interface DrainableServer {
  readonly pendingRequests: number
  readonly stop: (closeActiveConnections?: boolean) => Promise<void>
}

/**
 * Stops taking connections, waits up to `timeout` for the HTTP requests in flight, then closes what is left. It does
 * not wait for websockets, as Bun's graceful stop would: live clients reconnect, and a request cut short does not.
 */
export const drainServer = (server: DrainableServer, timeout: Duration.Input) =>
  Effect.sync(() => void server.stop()).pipe(
    Effect.andThen(Effect.sleep('20 millis').pipe(Effect.repeat({ until: () => server.pendingRequests === 0 }))),
    Effect.timeoutOption(timeout),
    Effect.andThen(Effect.promise(() => server.stop(true)))
  )
