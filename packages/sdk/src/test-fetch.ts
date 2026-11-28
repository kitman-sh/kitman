import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

/** Test `fetch` whose handler sees the real Request; handlers that read bodies return an Effect. */
export const testFetch = (handler: (request: Request) => Response | Effect.Effect<Response>): typeof fetch =>
  Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const response = handler(new Request(input, init))

      return Effect.runPromise(Effect.isEffect(response) ? response : Effect.succeed(response))
    },
    { preconnect: () => {} }
  )

export type RecordedRequest = {
  readonly url: string
  readonly method: string
  readonly headers: Headers
  readonly body: string | undefined
}

/** Snapshot a Request, reading its body text. */
export const recordRequest = (request: Request): Effect.Effect<RecordedRequest> =>
  Effect.map(
    Effect.promise(() => request.text()),
    body => ({
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: body === '' ? undefined : body
    })
  )

/** Decode a recorded JSON request body for structural assertions. */
export const jsonBody = (body: string | undefined) =>
  body === undefined ? Effect.undefined : Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(body)
