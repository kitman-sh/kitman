import { createId } from '@kitman/core'
import { users } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { afterAll, afterEach, describe, expect, it, vi } from '@effect/vitest'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { createAuth, createBetterAuthDb } from './auth'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const db = createBetterAuthDb(testPostgresUrl ?? 'postgres://unused')

const baseURL = 'http://localhost:3000'

const auth = createAuth({
  db,
  secret: testBetterAuthSecret,
  baseURL,
  githubClientId: 'github-client',
  githubClientSecret: 'github-secret',
  gitlabClientId: 'gitlab-client',
  gitlabClientSecret: 'gitlab-secret'
})

const emails: string[] = []

afterAll(() =>
  (emails.length === 0 ? Promise.resolve() : db.delete(users).where(inArray(users.email, emails))).finally(() =>
    db.$client.end()
  )
)

afterEach(() => {
  vi.restoreAllMocks()
})

type ProviderProfile = { readonly id: number; readonly email: string; readonly avatarUrl: string | null }

const cookiesOf = (headers: Headers) =>
  headers
    .getSetCookie()
    .filter(value => !/;\s*max-age=0\b/iu.test(value))
    .map(value => value.split(';')[0])
    .join('; ')

function fakeProviders(profiles: { readonly github?: ProviderProfile; readonly gitlab?: ProviderProfile }) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(input => {
    const url = input instanceof Request ? input.url : input.toString()
    const { github, gitlab } = profiles

    if (url === 'https://github.com/login/oauth/access_token')
      return Promise.resolve(Response.json({ access_token: 'github-token', token_type: 'bearer', scope: 'read:user' }))

    if (url === 'https://api.github.com/user' && github)
      return Promise.resolve(
        Response.json({ id: github.id, login: 'ada', name: 'Ada', email: github.email, avatar_url: github.avatarUrl })
      )

    if (url === 'https://api.github.com/user/emails' && github)
      return Promise.resolve(Response.json([{ email: github.email, primary: true, verified: true }]))

    if (url === 'https://gitlab.com/oauth/token')
      return Promise.resolve(Response.json({ access_token: 'gitlab-token', token_type: 'Bearer', expires_in: 7200 }))

    if (url === 'https://gitlab.com/api/v4/user' && gitlab)
      return Promise.resolve(
        Response.json({
          id: gitlab.id,
          username: 'ada',
          name: 'Ada',
          email: gitlab.email,
          avatar_url: gitlab.avatarUrl,
          state: 'active',
          locked: false
        })
      )

    return Promise.resolve(new Response('Not faked', { status: 404 }))
  })
}

const signUp = () =>
  Effect.gen(function* () {
    const email = `avatar-sources-${createId()}@example.com`

    emails.push(email)

    const signedUp = yield* Effect.promise(() =>
      auth.api.signUpEmail({ body: { email, password: 'correct-horse-battery', name: 'Ada' }, returnHeaders: true })
    )

    return { email, cookie: cookiesOf(signedUp.headers) }
  })

const returnFromProvider = (
  provider: 'github' | 'gitlab',
  started: { headers: Headers; response: { readonly url?: string | undefined } },
  cookie: string
) =>
  Effect.promise(() => {
    const state = new URL(started.response.url ?? '').searchParams.get('state') ?? ''
    const cookies = [cookie, cookiesOf(started.headers)].filter(value => value.length > 0).join('; ')

    return auth.handler(
      new Request(`${baseURL}/v1/auth/callback/${provider}?code=granted&state=${encodeURIComponent(state)}`, {
        headers: { cookie: cookies }
      })
    )
  })

const link = (cookie: string, provider: 'github' | 'gitlab') =>
  Effect.gen(function* () {
    const started = yield* Effect.promise(() =>
      auth.api.linkSocialAccount({
        body: { provider, callbackURL: '/settings' },
        headers: new Headers({ cookie }),
        returnHeaders: true
      })
    )

    const returned = yield* returnFromProvider(provider, started, cookie)

    expect(returned.headers.get('location')).toBe('/settings')
  })

const signIn = (provider: 'github' | 'gitlab') =>
  Effect.gen(function* () {
    const started = yield* Effect.promise(() =>
      auth.api.signInSocial({ body: { provider, callbackURL: '/' }, returnHeaders: true })
    )

    const returned = yield* returnFromProvider(provider, started, '')

    return cookiesOf(returned.headers)
  })

const sources = (cookie: string) =>
  Effect.promise(() => auth.api.profileAvatarSources({ headers: new Headers({ cookie }) }))

const encodeSetFromSourceBody = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ provider: Schema.String, avatarUrl: Schema.optionalKey(Schema.String) }))
)

const setFromSource = (cookie: string, provider: string, avatarUrl?: string) =>
  encodeSetFromSourceBody({ provider, ...(avatarUrl === undefined ? undefined : { avatarUrl }) }).pipe(
    Effect.orDie,
    Effect.flatMap(body =>
      Effect.promise(() =>
        auth.handler(
          new Request(`${baseURL}/v1/auth/profile/avatar-from-source`, {
            method: 'POST',
            headers: { cookie, origin: baseURL, 'content-type': 'application/json' },
            body
          })
        )
      )
    ),
    Effect.map(response => (response.ok ? ('saved' as const) : response.status))
  )

const avatarOf = (cookie: string) =>
  Effect.promise(() =>
    auth.api.getSession({ headers: new Headers({ cookie }), query: { disableCookieCache: true } })
  ).pipe(Effect.map(session => session?.user.image ?? null))

contract('Avatars of linked GitHub and GitLab accounts', () => {
  it.effect('reads the avatar of a linked GitHub account and sets the profile avatar from it', () =>
    Effect.gen(function* () {
      const { email, cookie } = yield* signUp()

      fakeProviders({ github: { id: 1001, email, avatarUrl: 'https://avatars.githubusercontent.com/u/1001' } })

      yield* link(cookie, 'github')

      expect(yield* sources(cookie)).toEqual([
        { provider: 'github', avatarUrl: 'https://avatars.githubusercontent.com/u/1001' }
      ])
      expect(yield* setFromSource(cookie, 'github')).toBe('saved')
      expect(yield* avatarOf(cookie)).toBe('https://avatars.githubusercontent.com/u/1001')
    })
  )

  it.effect('returns a source for each of a linked GitHub and GitLab account, and none when nothing is linked', () =>
    Effect.gen(function* () {
      const email = `avatar-sources-${createId()}@example.com`

      emails.push(email)

      const unlinked = yield* signUp()

      fakeProviders({
        github: { id: 2001, email, avatarUrl: 'https://avatars.githubusercontent.com/u/2001' },
        gitlab: {
          id: 3001,
          email,
          avatarUrl: 'https://gitlab.com/uploads/-/system/user/avatar/3001/a.png'
        }
      })

      const linked = yield* signIn('gitlab')

      yield* link(linked, 'github')

      expect(yield* sources(linked)).toEqual([
        { provider: 'github', avatarUrl: 'https://avatars.githubusercontent.com/u/2001' },
        { provider: 'gitlab', avatarUrl: 'https://gitlab.com/uploads/-/system/user/avatar/3001/a.png' }
      ])
      expect(yield* sources(unlinked.cookie)).toEqual([])
      expect(yield* setFromSource(unlinked.cookie, 'github')).toBe(404)
      expect(yield* setFromSource(linked, 'bitbucket')).toBe(400)
      expect(yield* avatarOf(unlinked.cookie)).toBeNull()
    })
  )

  it.effect(
    'returns a source for each of two linked GitHub accounts, newest first, and sets the avatar from either',
    () =>
      Effect.gen(function* () {
        const { email, cookie } = yield* signUp()
        const older = 'https://avatars.githubusercontent.com/u/6001'
        const newer = 'https://avatars.githubusercontent.com/u/6002'

        fakeProviders({ github: { id: 6001, email, avatarUrl: older } })
        yield* link(cookie, 'github')
        vi.restoreAllMocks()
        fakeProviders({ github: { id: 6002, email, avatarUrl: newer } })
        yield* link(cookie, 'github')

        expect(yield* sources(cookie)).toEqual([
          { provider: 'github', avatarUrl: newer },
          { provider: 'github', avatarUrl: older }
        ])
        expect(yield* setFromSource(cookie, 'github')).toBe('saved')
        expect(yield* avatarOf(cookie)).toBe(newer)
        expect(yield* setFromSource(cookie, 'github', older)).toBe('saved')
        expect(yield* avatarOf(cookie)).toBe(older)
        expect(yield* setFromSource(cookie, 'github', 'https://example.test/not-linked.png')).toBe(404)
        expect(yield* avatarOf(cookie)).toBe(older)
      })
  )

  it.effect('refuses to set the avatar from a session revoked while its cookie cache is still valid', () =>
    Effect.gen(function* () {
      const { email, cookie } = yield* signUp()

      fakeProviders({ github: { id: 5001, email, avatarUrl: 'https://avatars.githubusercontent.com/u/5001' } })

      yield* link(cookie, 'github')
      yield* Effect.promise(() => auth.api.signOut({ headers: new Headers({ cookie }) }))

      expect(yield* sources(cookie)).toHaveLength(1)
      expect(yield* setFromSource(cookie, 'github')).toBe(401)

      const [stored] = yield* Effect.promise(() =>
        db.select({ image: users.image }).from(users).where(eq(users.email, email))
      )

      expect(stored?.image).toBeNull()
    })
  )

  it.effect(
    'stores the avatar of a GitHub sign-in, follows it on the next sign-in and drops one that is no image address',
    () =>
      Effect.gen(function* () {
        const email = `avatar-sources-${createId()}@example.com`

        emails.push(email)

        const signInWithAvatar = (avatarUrl: string | null) =>
          Effect.gen(function* () {
            fakeProviders({ github: { id: 4001, email, avatarUrl } })

            const cookie = yield* signIn('github')

            vi.restoreAllMocks()

            return cookie
          })

        const first = yield* signInWithAvatar('https://avatars.githubusercontent.com/u/4001?v=1')

        expect(yield* sources(first)).toEqual([
          { provider: 'github', avatarUrl: 'https://avatars.githubusercontent.com/u/4001?v=1' }
        ])

        const second = yield* signInWithAvatar('https://avatars.githubusercontent.com/u/4001?v=2')

        expect(yield* sources(second)).toEqual([
          { provider: 'github', avatarUrl: 'https://avatars.githubusercontent.com/u/4001?v=2' }
        ])

        const third = yield* signInWithAvatar('javascript:alert(1)')

        expect(yield* sources(third)).toEqual([])
      })
  )
})
