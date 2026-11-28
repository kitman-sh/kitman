import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { decodePathSlashes, rawQuery } from './raw-query'

const routes = new Elysia()
  .get('/kits/:name', ({ params }) => params.name, { transform: rawQuery })
  .get('/workspaces/:workspaceId/program-loops/:loop/schedule', ({ params }) => params.loop)
  .get('/health', () => 'ok')

const app = new Elysia().onTransform({ as: 'global' }, decodePathSlashes).group('/v1', group => group.use(routes))

const body = (path: string) =>
  Effect.promise(() => app.handle(new Request(`http://localhost/v1${path}`)).then(response => response.text()))

describe('decodePathSlashes', () => {
  it.effect('gives a route the scoped Kit name its path encodes', () =>
    Effect.gen(function* () {
      expect(yield* body('/kits/%40acme%2Ftriage')).toBe('@acme/triage')
    })
  )

  it.effect('gives every route in the app its decoded param, as for a Loop id with a slash', () =>
    Effect.gen(function* () {
      expect(yield* body('/workspaces/w/program-loops/acme%2freview/schedule')).toBe('acme/review')
    })
  )

  it.effect('leaves a route with no params alone', () =>
    Effect.gen(function* () {
      expect(yield* body('/health')).toBe('ok')
    })
  )
})
