import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { cliSessionChecker } from './cli-session'
import { cliTest, fakeFetch, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const storeLogin = (accessToken: string) =>
  writeAuthStore({ sessions: { [apiUrl]: { accessToken, refreshToken: `${accessToken}-refresh` } } })

/** Kitman refusing every login but `current`. */
const fakeKitman = (current: string) => {
  const routes: string[] = []

  const fetch = fakeFetch((url, init) => {
    routes.push(new URL(url).pathname)

    if (url.endsWith('/v1/auth/oauth2/token')) return Response.json({ error: 'invalid_grant' }, { status: 400 })

    return new Headers(init?.headers).get('authorization') === `Bearer ${current}`
      ? Response.json({ actorType: 'human', actorId: 'user-1', userId: 'user-1' })
      : new Response(null, { status: 401 })
  })

  return { routes, fetch }
}

describe('the kitman login on a Runner’s machine', () => {
  it.live('asks about a refused login once, until another is stored', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman('renewed')
        const login = cliSessionChecker(apiUrl)
        const check = login.check.pipe(withFetch(kitman.fetch))
        yield* storeLogin('expired')

        yield* check
        yield* check

        expect(login.expired()).toBe(true)
        expect(kitman.routes).toEqual(['/v1/me', '/v1/auth/oauth2/token'])

        yield* storeLogin('renewed')
        yield* check

        expect(login.expired()).toBe(false)
        expect(kitman.routes).toHaveLength(3)
      })
    )
  )

  it.live('is not expired when none is stored', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman('renewed')
        const login = cliSessionChecker(apiUrl)
        yield* login.check.pipe(withFetch(kitman.fetch))

        expect([login.expired(), kitman.routes]).toEqual([false, []])
      })
    )
  )
})
