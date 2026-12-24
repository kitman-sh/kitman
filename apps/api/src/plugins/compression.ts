import { negotiateEncoding } from '@kitman/core/accept-encoding'
import { Compression } from '@kitman/core/compression'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import Elysia, { ElysiaCustomStatusResponse } from 'elysia'

const MinCompressedLength = 1_024

const offered = ['zstd', 'br', 'gzip'] as const

const compress = (body: Uint8Array, encoding: (typeof offered)[number]) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const compression = yield* Compression
      const codec = compression[encoding === 'br' ? 'brotli' : encoding]

      return yield* codec.compress(body, { level: encoding === 'zstd' ? 3 : 4 })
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

/** Negotiates compression for JSON responses. */
export const compressionPlugin = new Elysia({ name: 'kitman/compression' }).mapResponse(
  { as: 'global' },
  ({ request, responseValue, set }) => {
    const custom = responseValue instanceof ElysiaCustomStatusResponse ? responseValue : undefined
    const body = custom === undefined ? responseValue : custom.response

    if (!isJsonBody(body)) return unchanged(responseValue)

    set.headers.vary = set.headers.vary === undefined ? 'accept-encoding' : `${set.headers.vary}, accept-encoding`

    const encoding = negotiateEncoding(request.headers.get('accept-encoding'), offered)

    if (!encoding) return unchanged(responseValue)

    const bytes = new TextEncoder().encode(JSON.stringify(body))

    if (bytes.length < MinCompressedLength) return unchanged(responseValue)

    set.headers['content-type'] = 'application/json;charset=utf-8'
    set.headers['content-encoding'] = encoding

    return compress(bytes, encoding).then(
      compressed => new Response(compressed, { status: custom?.code ?? set.status })
    )
  }
)
