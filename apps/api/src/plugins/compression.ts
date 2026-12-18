import { acceptsGzip } from '@kitman/core/accept-encoding'
import { Compression } from '@kitman/core/compression'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import Elysia, { ElysiaCustomStatusResponse } from 'elysia'

/** Below this, gzip's framing costs about what it saves. */
const MinCompressedLength = 1_024

/** Level 4 balances compression ratio and CPU cost while running asynchronously off the event loop. */
const CompressionLevel = 4

const gzipped = (text: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* Compression).gzip.compress(new TextEncoder().encode(text), { level: CompressionLevel })
    }).pipe(Effect.provide(Compression.layer))
  )

/** A body Elysia would send as JSON: a plain object or an array, not a Response, stream, file or class instance. */
const isJsonBody = <Value>(value: Value): value is Value & object => {
  if (!RuntimeType.isObject(value)) return false

  const prototype = Object.getPrototypeOf(value)

  return Array.isArray(value) || prototype === Object.prototype || prototype === null
}

/**
 * The answer for a response left as it is. Elysia 1.4's error path sends whatever a mapResponse hook returns, so an
 * undefined would send an error with an empty body; the value goes back unchanged, which its other paths treat alike.
 */
const unchanged = <Value>(value: Value) =>
  // SAFETY: Elysia maps any value a mapResponse hook returns as it maps a handler's, not only a Response.
  value as Response

/** Gzips JSON bodies for clients that accept gzip, since nothing in front of the API compresses. */
export const compressionPlugin = new Elysia({ name: 'kitman/compression' }).mapResponse(
  { as: 'global' },
  ({ request, responseValue, set }) => {
    if (!acceptsGzip(request.headers.get('accept-encoding'))) return unchanged(responseValue)

    const custom = responseValue instanceof ElysiaCustomStatusResponse ? responseValue : undefined
    const body = custom === undefined ? responseValue : custom.response

    if (!isJsonBody(body)) return unchanged(responseValue)

    const text = JSON.stringify(body)

    if (text.length < MinCompressedLength) return unchanged(responseValue)

    set.headers['content-type'] = 'application/json;charset=utf-8'
    set.headers['content-encoding'] = 'gzip'
    set.headers.vary = set.headers.vary === undefined ? 'accept-encoding' : `${set.headers.vary}, accept-encoding`

    return gzipped(text).then(compressed => new Response(compressed, { status: custom?.code ?? set.status }))
  }
)
