import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { lookup } from 'node:dns'
import { connect, isIP } from 'node:net'

export class EgressLookupFailed extends Data.TaggedError('EgressLookupFailed')<{ readonly reason: string }> {}

export class EgressUpstreamUnreachable extends Data.TaggedError('EgressUpstreamUnreachable')<{
  readonly reason: string
}> {}

export type Lookup = (host: string) => Effect.Effect<readonly string[], EgressLookupFailed>

/** Every address `host` has on this machine, as any of its programs would find them. */
export const machineLookup: Lookup = host =>
  Effect.callback(resume => {
    lookup(host, { all: true }, (error, found) =>
      resume(
        error === null
          ? Effect.succeed(found.map(({ address }) => address))
          : Effect.fail(new EgressLookupFailed({ reason: error.message }))
      )
    )
  })

/** The addresses of `host`: itself if it is one, so that it is judged like any other. */
export const addressesOf = (host: string, find: Lookup) => (isIP(host) === 0 ? find(host) : Effect.succeed([host]))

/** One address that does not answer leaves time for the next. */
const connectWithin = '4 seconds'

/** A connection to exactly `address`, destroyed with the scope. */
export const connectedTo = (address: string, port: number) =>
  Effect.gen(function* () {
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() => connect({ host: address, port, allowHalfOpen: true })),
      opened => Effect.sync(() => opened.destroy())
    )

    yield* Effect.callback<void, EgressUpstreamUnreachable>(resume => {
      socket.once('connect', () => resume(Effect.void))
      // Stays for the socket's life: without a listener, an error ends the process.
      socket.on('error', ({ message }) => resume(Effect.fail(new EgressUpstreamUnreachable({ reason: message }))))
    }).pipe(
      Effect.timeoutOrElse({
        duration: connectWithin,
        orElse: () => Effect.fail(new EgressUpstreamUnreachable({ reason: `no answer in ${connectWithin}` }))
      })
    )

    return socket
  })

export type Connect = typeof connectedTo

/** A connection to the first of `addresses` that answers, and which it is. */
export const connectedToFirst = (addresses: readonly string[], port: number, connect: Connect) =>
  Effect.firstSuccessOf(addresses.map(address => Effect.map(connect(address, port), socket => ({ address, socket }))))
