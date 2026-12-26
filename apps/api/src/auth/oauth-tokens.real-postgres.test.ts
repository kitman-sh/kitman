import { createId } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate } from '@kitman/core/time'
import { accounts, jwkss } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { linkOAuthAccount } from 'better-auth/oauth2'
import { symmetricEncrypt } from 'better-auth/crypto'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { describe, expect, it } from '@effect/vitest'
import { AppConfig } from '../infra/config'
import { BetterAuthLive, BetterAuthService, createBetterAuthDb } from './auth'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const boot = <A, E>(use: Effect.Effect<A, E, BetterAuthService>) =>
  use.pipe(
    Effect.provide(
      BetterAuthLive.pipe(
        Layer.provide(
          Layer.succeed(
            AppConfig,
            AppConfig.of({
              postgresUrl: Redacted.make(testPostgresUrl ?? 'postgres://unused'),
              betterAuthSecret: Redacted.make(testBetterAuthSecret),
              betterAuthUrl: 'http://localhost:3000',
              githubClientId: 'github-client',
              githubClientSecret: Redacted.make('github-secret'),
              cliOauthClientId: 'kitman-cli',
              corsOrigins: [],
              port: 3000
            })
          )
        )
      )
    )
  )

const signUp = (auth: BetterAuthService['Service']['auth']) =>
  Effect.gen(function* () {
    const email = `tokens-${createId()}@example.com`

    const { user } = yield* Effect.promise(() =>
      auth.api.signUpEmail({ body: { email, password: 'correct-horse-battery', name: 'Tokens' } })
    )

    return { userId: user.id, email }
  })

contract('stored signing keys', () => {
  it.live('are deleted at boot when another secret encrypted them, and kept otherwise', () =>
    Effect.acquireUseRelease(
      Effect.sync(() => createBetterAuthDb(testPostgresUrl ?? 'postgres://unused')),
      db =>
        Effect.gen(function* () {
          const sealed = (secret: string) =>
            Effect.gen(function* () {
              const id = createId()
              const privateKey = yield* Effect.promise(() => symmetricEncrypt({ key: secret, data: '{}' }))

              yield* Effect.promise(() =>
                db.insert(jwkss).values({
                  id,
                  publicKey: '{}',
                  privateKey: encodeJsonStringSync(privateKey),
                  // Older than any key in use, so no test that signs meanwhile takes this one.
                  createdAt: toDate(0)
                })
              )

              return id
            })

          const own = yield* sealed(testBetterAuthSecret)
          const other = yield* sealed('the-secret-this-kitman-had-before')

          yield* boot(Effect.void)

          const left = yield* Effect.promise(() =>
            db
              .select()
              .from(jwkss)
              .where(inArray(jwkss.id, [own, other]))
          )

          expect(left.map(key => key.id)).toEqual([own])

          yield* Effect.promise(() => db.delete(jwkss).where(eq(jwkss.id, own)))
        }),
      db => Effect.promise(() => db.$client.end())
    )
  )
})

contract('stored sign-in tokens', () => {
  it.live('encrypts plaintext tokens at boot, drops the ID token, and leaves the rows alone on the next boot', () =>
    Effect.acquireUseRelease(
      Effect.sync(() => createBetterAuthDb(testPostgresUrl ?? 'postgres://unused')),
      db =>
        Effect.gen(function* () {
          const { userId } = yield* boot(Effect.flatMap(BetterAuthService, ({ auth }) => signUp(auth)))
          const id = createId()

          yield* Effect.promise(() =>
            db.insert(accounts).values({
              id,
              accountId: `github-${id}`,
              providerId: 'github',
              userId,
              accessToken: 'gho_plaintextaccess',
              refreshToken: 'ghr_plaintextrefresh',
              idToken: 'eyJ.id.token'
            })
          )

          const row = () => Effect.promise(() => db.select().from(accounts).where(eq(accounts.id, id)))

          yield* boot(Effect.void)

          const [encrypted] = yield* row()

          expect(encrypted?.accessToken).not.toContain('plaintext')
          expect(encrypted?.refreshToken).not.toContain('plaintext')
          expect(encrypted?.idToken).toBeNull()

          const token = yield* boot(
            Effect.flatMap(BetterAuthService, ({ auth }) =>
              Effect.promise(() => auth.api.getAccessToken({ body: { accountId: id, userId } }))
            )
          )

          expect(token.accessToken).toBe('gho_plaintextaccess')
          expect(yield* row()).toEqual([encrypted])
        }),
      db => Effect.promise(() => db.$client.end())
    )
  )

  it.live('stores a newly linked account with encrypted tokens and no ID token', () =>
    Effect.acquireUseRelease(
      Effect.sync(() => createBetterAuthDb(testPostgresUrl ?? 'postgres://unused')),
      db =>
        boot(
          Effect.gen(function* () {
            const { auth } = yield* BetterAuthService
            const { userId, email } = yield* signUp(auth)
            const context = yield* Effect.promise(() => auth.$context)
            const accountId = `github-${createId()}`

            const linked = yield* Effect.promise(() =>
              linkOAuthAccount(
                // SAFETY: linking reads only the endpoint context's `context`, which Kitman's options narrow.
                { context } as Parameters<typeof linkOAuthAccount>[0],
                {
                  link: { userId, email },
                  userInfo: { email, emailVerified: true, name: 'Tokens' },
                  account: {
                    providerId: 'github',
                    accountId,
                    accessToken: 'gho_linkedaccess',
                    refreshToken: 'ghr_linkedrefresh',
                    idToken: 'eyJ.linked.id'
                  },
                  profile: {}
                }
              )
            )

            expect(linked).toEqual({ linked: true })

            const [stored] = yield* Effect.promise(() =>
              db.select().from(accounts).where(eq(accounts.accountId, accountId))
            )

            expect(stored?.accessToken).not.toContain('linked')
            expect(stored?.refreshToken).not.toContain('linked')
            expect(stored?.idToken).toBeNull()
          })
        ),
      db => Effect.promise(() => db.$client.end())
    )
  )
})
