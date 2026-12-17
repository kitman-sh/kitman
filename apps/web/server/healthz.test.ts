import { afterEach, describe, expect, test, vi } from 'vitest'

afterEach(() => vi.unstubAllGlobals())

describe('healthz route', () => {
  test('returns a lightweight ok payload without invoking SSR', async () => {
    vi.stubGlobal('defineEventHandler', <Handler>(handler: Handler) => handler)

    const { default: handler } = await import('./routes/healthz.get')

    // SAFETY: the healthz handler takes no event fields and returns a plain liveness object.
    expect(handler({} as never)).toEqual({ ok: true })
  })
})
