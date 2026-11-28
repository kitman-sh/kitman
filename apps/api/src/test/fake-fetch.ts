import * as Effect from 'effect/Effect'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import { HostResolver } from '../services/forge-http'

export type FakeFetchCall = { readonly url: string; readonly init: RequestInit | undefined }

/**
 * Serves Effect HTTP client calls from `respond` and records each call. A host resolves to `addresses[host]`, or else
 * to a public address.
 */
export function withFakeFetch(
  respond: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
  addresses: Readonly<Record<string, readonly string[]>> = {}
) {
  const calls: FakeFetchCall[] = []

  const fetch: typeof globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString()
      calls.push({ url, init })

      return Promise.resolve(respond(url, init))
    },
    { preconnect: () => undefined }
  )

  return {
    calls,
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provideService(HostResolver, host => Effect.succeed(addresses[host] ?? ['93.184.215.14']))
      )
  }
}
