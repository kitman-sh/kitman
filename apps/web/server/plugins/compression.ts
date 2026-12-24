import { negotiateEncoding } from '@kitman/core/accept-encoding'
import { Compression } from '@kitman/core/compression'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'

const offered = ['zstd', 'br', 'gzip'] as const

type Encoding = (typeof offered)[number]

const compressed = (text: string, encoding: Encoding) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const compression = yield* Compression
      const bytes = new TextEncoder().encode(text)

      switch (encoding) {
        case 'zstd':
          return yield* compression.zstd.compress(bytes, { level: 3 })
        case 'br':
          return yield* compression.brotli.compress(bytes, { level: 4 })
        case 'gzip':
          return yield* compression.gzip.compress(bytes)
      }
    }).pipe(Effect.provide(Compression.layer))
  )

/** Below this, compression's framing costs about what it saves. */
const MinCompressedLength = 1_024

/**
 * Compresses server-rendered pages with the best coding the client accepts, since nothing in front of the web server
 * compresses; assets are precompressed at build.
 */
export default defineNitroPlugin(nitroApp => {
  nitroApp.hooks.hook('render:response', async (response, { event }) => {
    if (!RuntimeType.isString(response.body) || response.body.length < MinCompressedLength) return

    // Nuxt's error handler fetches this render and reads it as text before sending it on.
    if (event.context?.nuxt?.['~rendering-error']) return

    const encoding = negotiateEncoding(getRequestHeader(event, 'accept-encoding'), offered)

    if (!encoding) return

    const vary = response.headers?.vary

    response.body = await compressed(response.body, encoding)
    response.headers = {
      ...response.headers,
      'content-encoding': encoding,
      vary: vary === undefined ? 'accept-encoding' : `${vary}, accept-encoding`
    }
  })
})
