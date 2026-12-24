import { describe, expect, it } from '@effect/vitest'
import { Compression } from '@kitman/core/compression'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { afterEach, vi } from 'vitest'

afterEach(() => vi.unstubAllGlobals())

type RenderResponse = { body: string | Uint8Array; headers?: Record<string, string> }

type RenderEvent = { acceptEncoding?: string; context?: { nuxt?: { '~rendering-error'?: boolean } } }

type RenderHook = (response: RenderResponse, context: { event: RenderEvent }) => void | Promise<void>

const page = `<!DOCTYPE html><html><body>${'<p>Inbox</p>'.repeat(200)}</body></html>`

/** The plugin's render:response hook, with the Nitro globals it uses stubbed. */
const renderHook = Effect.gen(function* () {
  const hooks: RenderHook[] = []

  vi.stubGlobal('defineNitroPlugin', <Plugin>(plugin: Plugin) => plugin)
  vi.stubGlobal('getRequestHeader', (event: RenderEvent) => event.acceptEncoding)

  const { default: plugin } = yield* Effect.promise(() => import('./plugins/compression'))

  // SAFETY: the plugin only registers hooks, which is all this stand-in for the Nitro app records.
  plugin({ hooks: { hook: (_name: string, hook: RenderHook) => void hooks.push(hook) } } as never)

  const [hook] = hooks

  return hook ?? (yield* Effect.die('the plugin registered no render:response hook'))
})

describe('server-rendered page compression', () => {
  it.effect('sends a page as the best coding the client accepts, keeping its other headers', () =>
    Effect.gen(function* () {
      const hook = yield* renderHook

      for (const [acceptEncoding, encoding] of [
        ['gzip, deflate, br, zstd', 'zstd'],
        ['gzip, br', 'br'],
        ['gzip', 'gzip'],
        ['x-gzip', 'gzip'],
        ['zstd;q=0.5, br;q=0.8, gzip', 'gzip'],
        ['zstd;q=0, br;q=0.9, gzip;q=0.9', 'br'],
        ['*', 'zstd']
      ] as const) {
        const response: RenderResponse = { body: page, headers: { 'content-type': 'text/html', vary: 'origin' } }

        yield* Effect.promise(() => Promise.resolve(hook(response, { event: { acceptEncoding } })))

        expect({ acceptEncoding, headers: response.headers }).toEqual({
          acceptEncoding,
          headers: { 'content-type': 'text/html', 'content-encoding': encoding, vary: 'origin, accept-encoding' }
        })
        expect({ acceptEncoding, html: yield* decompressedText(response.body, encoding) }).toEqual({
          acceptEncoding,
          html: page
        })
      }
    })
  )

  it.effect('adds Vary accept-encoding when the page has no Vary', () =>
    Effect.gen(function* () {
      const hook = yield* renderHook
      const response: RenderResponse = { body: page }

      yield* Effect.promise(() => Promise.resolve(hook(response, { event: { acceptEncoding: 'br' } })))

      expect(response.headers).toEqual({ 'content-encoding': 'br', vary: 'accept-encoding' })
      expect(yield* decompressedText(response.body, 'br')).toBe(page)
    })
  )

  it.effect('sends small pages and pages for clients accepting none of zstd, br or gzip as they are', () =>
    Effect.gen(function* () {
      const hook = yield* renderHook

      for (const [body, acceptEncoding] of [
        ['<p>small</p>', 'zstd, br, gzip'],
        [page, undefined],
        [page, 'deflate'],
        [page, 'identity'],
        [page, 'zstd;q=0, br;q=0, gzip;q=0'],
        [page, '*;q=0']
      ] as const) {
        const response: RenderResponse = { body, headers: { 'content-type': 'text/html' } }

        yield* Effect.promise(() =>
          Promise.resolve(hook(response, { event: acceptEncoding === undefined ? {} : { acceptEncoding } }))
        )

        expect({ acceptEncoding, response }).toEqual({
          acceptEncoding,
          response: { body, headers: { 'content-type': 'text/html' } }
        })
      }
    })
  )

  it.effect("leaves Nuxt's error-page render readable as text by the error handler that fetched it", () =>
    Effect.gen(function* () {
      const hook = yield* renderHook
      const response: RenderResponse = { body: page, headers: { 'content-type': 'text/html' } }

      // Nuxt's error handler renders the page through localFetch, forwarding the client's headers.
      yield* Effect.promise(() =>
        Promise.resolve(
          hook(response, {
            event: { acceptEncoding: 'zstd, br, gzip', context: { nuxt: { '~rendering-error': true } } }
          })
        )
      )

      const html = RuntimeType.isString(response.body) ? response.body : new TextDecoder().decode(response.body)

      expect(html).toBe(page)
    })
  )
})

function decompressedText(body: string | Uint8Array, encoding: 'zstd' | 'br' | 'gzip') {
  return Effect.gen(function* () {
    const bytes = RuntimeType.isString(body) ? new TextEncoder().encode(body) : body
    const compression = yield* Compression

    return new TextDecoder().decode(yield* compression[encoding === 'br' ? 'brotli' : encoding].decompress(bytes))
  }).pipe(Effect.provide(Compression.layer))
}
