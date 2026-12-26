import { afterAll, describe, expect, it } from '@effect/vitest'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import { apiOrigin, signedInApp } from '../signed-in.test-support'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const web = 'https://kitman.example'

const allowed = 'http://localhost:5173'

const app = signedInApp({ KITMAN_WEB_URL: `${web}/app`, CORS_ORIGINS: `${allowed},http://localhost:8080` })

contract("A signed-in browser's writes", () => {
  afterAll(() => app.dispose())

  it.live("are taken from Kitman's own pages alone, whatever their body or method", () =>
    Effect.gen(function* () {
      const ada = yield* app.person('origin')
      const workspaceId = yield* app.workspace({ owner: ada, admin: undefined, member: undefined })

      const write = (headers: Record<string, string>) =>
        Effect.map(
          app.call('POST', `/v1/workspaces/${workspaceId}/teams`, {
            headers: { cookie: ada.cookie, ...headers },
            form: { name: 'Forged', key: 'FRG' }
          }),
          response => response.status
        )

      for (const origin of ['http://localhost:9000', 'https://docs.kitman.example', `${web}.evil.example`, 'null', ''])
        expect([origin, yield* write({ origin })]).toEqual([origin, 403])

      expect(yield* write({})).toBe(403)

      const elsewhere = { cookie: ada.cookie, origin: 'http://localhost:9000' }

      for (const [method, path, body] of [
        ['PATCH', '', { name: 'Forged' }],
        ['PUT', '/storage', { runFileRetentionDays: 30 }],
        ['DELETE', '/forge-connections/none', undefined]
      ] as const)
        expect([
          method,
          (yield* app.call(method, `/v1/workspaces/${workspaceId}${path}`, {
            headers: elsewhere,
            ...(body === undefined ? undefined : { body })
          })).status
        ]).toEqual([method, 403])

      const rename = (origin: string) =>
        Effect.map(
          app.call('PATCH', `/v1/workspaces/${workspaceId}`, {
            headers: { cookie: ada.cookie, origin },
            body: { name: `Renamed ${app.id}` }
          }),
          response => response.status
        )

      for (const origin of [web, apiOrigin, allowed]) expect([origin, yield* rename(origin)]).toEqual([origin, 200])
    })
  )

  it.live('do not concern a read, or a caller with a key of its own', () =>
    Effect.gen(function* () {
      const ada = yield* app.person('origin-read')

      const read = yield* app.call('GET', '/v1/me', {
        headers: { cookie: ada.cookie, origin: 'http://localhost:9000' }
      })

      expect(read.status).toBe(200)
      expect((yield* app.call('POST', '/v1/workspaces', { bearer: 'unknown', body: { name: 'A' } })).status).toBe(401)
    })
  )
})
