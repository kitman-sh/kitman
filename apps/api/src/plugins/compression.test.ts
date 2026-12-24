import { describe, expect, it } from '@effect/vitest'
import { Compression } from '@kitman/core/compression'
import * as Effect from 'effect/Effect'
import Elysia from 'elysia'
import { compressionPlugin } from './compression'

const large = { items: Array.from({ length: 100 }, (_, index) => ({ index, title: `Task ${index}` })) }

const app = new Elysia()
  .use(compressionPlugin)
  .onRequest(({ set }) => {
    set.headers.vary = 'origin'
  })
  .onError(({ code, set }) => {
    set.status = code === 'NOT_FOUND' ? 404 : 500

    return { error: { code, detail: 'x'.repeat(code === 'NOT_FOUND' ? 10 : 2_000) } }
  })
  .get('/throws', () => {
    throw new Error('boom')
  })
  .get('/large', ({ cookie }) => {
    cookie.seen?.set({ value: 'yes' })

    return large
  })
  .get('/small', () => ({ ok: true }))
  .get('/missing', ({ status }) => status(404, large))
  .get('/own', () => new Response(JSON.stringify(large), { headers: { 'content-type': 'application/json' } }))

const get = (path: string, acceptEncoding?: string) =>
  Effect.promise(() =>
    app.handle(
      new Request(
        `http://localhost${path}`,
        acceptEncoding === undefined ? {} : { headers: { 'accept-encoding': acceptEncoding } }
      )
    )
  )

const unzippedJson = (body: Uint8Array) =>
  Effect.gen(function* () {
    const unzipped = yield* (yield* Compression).gzip.decompress(body)

    return yield* Effect.promise(() => new Response(unzipped).json())
  }).pipe(Effect.provide(Compression.layer))

const bytes = (response: Response) =>
  Effect.promise(() => response.arrayBuffer()).pipe(Effect.map(body => new Uint8Array(body)))

describe('compressionPlugin', () => {
  it.effect('gzips a large JSON body the client accepts gzip for, keeping its headers and cookies', () =>
    Effect.gen(function* () {
      const response = yield* get('/large', 'gzip, deflate, br')
      const body = yield* bytes(response)

      expect(response.status).toBe(200)
      expect(response.headers.get('content-encoding')).toBe('gzip')
      expect(response.headers.get('content-type')).toBe('application/json;charset=utf-8')
      expect(response.headers.get('vary')).toBe('origin, accept-encoding')
      expect(response.headers.get('set-cookie')).toContain('seen=yes')
      expect(yield* unzippedJson(body)).toEqual(large)
    })
  )

  it.effect('keeps the status a route answers with', () =>
    Effect.gen(function* () {
      const response = yield* get('/missing', 'gzip')
      const body = yield* bytes(response)

      expect(response.status).toBe(404)
      expect(response.headers.get('content-encoding')).toBe('gzip')
      expect(yield* unzippedJson(body)).toEqual(large)
    })
  )

  it.effect('keeps the body an error handler answers with, compressing it when large', () =>
    Effect.gen(function* () {
      for (const acceptEncoding of [undefined, 'gzip']) {
        const missing = yield* get('/nowhere', acceptEncoding)

        expect(missing.status).toBe(404)
        expect(missing.headers.get('content-encoding')).toBeNull()
        expect(yield* Effect.promise(() => missing.json())).toEqual({
          error: { code: 'NOT_FOUND', detail: 'x'.repeat(10) }
        })
      }

      const failed = yield* get('/throws', 'gzip')
      const body = yield* bytes(failed)

      expect(failed.status).toBe(500)
      expect(failed.headers.get('content-encoding')).toBe('gzip')
      expect(yield* unzippedJson(body)).toEqual({
        error: { code: 'UNKNOWN', detail: 'x'.repeat(2_000) }
      })
    })
  )

  it.effect('sends small bodies, clients without gzip and Responses a route built as they are', () =>
    Effect.gen(function* () {
      for (const [path, acceptEncoding, expected] of [
        ['/small', 'gzip', { ok: true }],
        ['/large', undefined, large],
        ['/large', 'br', large],
        ['/large', 'br, gzip;q=0', large],
        ['/own', 'gzip', large]
      ] as const) {
        const response = yield* get(path, acceptEncoding)

        expect(response.headers.get('content-encoding')).toBeNull()
        expect(yield* Effect.promise(() => response.json())).toEqual(expected)
      }
    })
  )
})
