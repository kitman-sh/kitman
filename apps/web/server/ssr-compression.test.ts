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
  it.effect('gzips a page the client accepts gzip for, keeping its other headers', () =>
    Effect.gen(function* () {
      const hook = yield* renderHook
      const response: RenderResponse = { body: page, headers: { 'content-type': 'text/html', vary: 'origin' } }

      yield* Effect.promise(() => Promise.resolve(hook(response, { event: { acceptEncoding: 'gzip, br' } })))

      expect(response.headers).toEqual({
        'content-type': 'text/html',
        'content-encoding': 'gzip',
        vary: 'origin, accept-encoding'
      })
      expect(yield* gunzipText(response.body)).toBe(page)
    })
  )

  it.effect('sends small pages and pages for clients without gzip as they are', () =>
    Effect.gen(function* () {
      const hook = yield* renderHook

      for (const [body, acceptEncoding] of [
        ['<p>small</p>', 'gzip'],
        [page, undefined],
        [page, 'br']
      ] as const) {
        const response: RenderResponse = { body, headers: { 'content-type': 'text/html' } }

        yield* Effect.promise(() =>
          Promise.resolve(hook(response, { event: acceptEncoding === undefined ? {} : { acceptEncoding } }))
        )

        expect(response).toEqual({ body, headers: { 'content-type': 'text/html' } })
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
          hook(response, { event: { acceptEncoding: 'gzip, br', context: { nuxt: { '~rendering-error': true } } } })
        )
      )

      const html = RuntimeType.isString(response.body) ? response.body : new TextDecoder().decode(response.body)

      expect(html).toBe(page)
    })
  )
})

function gunzipText(body: string | Uint8Array) {
  return Effect.gen(function* () {
    const bytes = RuntimeType.isString(body) ? new TextEncoder().encode(body) : body

    return new TextDecoder().decode(yield* (yield* Compression).gzip.decompress(bytes))
  }).pipe(Effect.provide(Compression.layer))
}
