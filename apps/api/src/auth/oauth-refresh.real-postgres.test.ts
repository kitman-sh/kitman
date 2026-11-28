import { createId } from '@kitman/core'
import { digestSha256, randomBase64Url } from '@kitman/core/crypto'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { oauthRefreshTokens } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { describe, expect, it } from '@effect/vitest'
import { AppConfig } from '../infra/config'
import { BetterAuthLive, BetterAuthService, createBetterAuthDb } from './auth'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const baseUrl = 'http://localhost:3000'

const cliOauthClientId = `cli-refresh-${createId()}`

const redirectUri = 'http://127.0.0.1:43123/auth/callback'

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
              betterAuthUrl: baseUrl,
              cliOauthClientId,
              corsOrigins: [],
              port: 3000
            })
          )
        )
      )
    )
  )

type Auth = BetterAuthService['Service']['auth']

const TokenBody = Schema.Struct({ refresh_token: Schema.String })

const ConsentBody = Schema.Struct({ url: Schema.String })

const respond = (request: Request, auth: Auth) => Effect.promise(() => auth.handler(request))

const bodyOf = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, response: Response) =>
  Effect.promise(() => response.json()).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)), Effect.orDie)

const postToken = (auth: Auth, body: Record<string, string>) =>
  respond(
    new Request(`${baseUrl}/v1/auth/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body)
    }),
    auth
  )

/** A login as the CLI gets one: browser sign-in, consent, then a code exchanged for tokens. */
const logIn = (auth: Auth) =>
  Effect.gen(function* () {
    const signUp = yield* Effect.promise(() =>
      auth.api.signUpEmail({
        body: { email: `refresh-${createId()}@example.com`, password: 'correct-horse-battery', name: 'Refresh' },
        returnHeaders: true
      })
    )

    const cookie = signUp.headers
      .getSetCookie()
      .map(value => value.split(';')[0])
      .join('; ')

    const verifier = randomBase64Url(32)
    const authorizeUrl = new URL(`${baseUrl}/v1/auth/oauth2/authorize`)

    authorizeUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: cliOauthClientId,
      redirect_uri: redirectUri,
      scope: 'openid offline_access kitman:cli',
      code_challenge: digestSha256(verifier, 'base64url'),
      code_challenge_method: 'S256',
      state: 'state'
    }).toString()

    const authorized = yield* respond(new Request(authorizeUrl, { headers: { cookie } }), auth)
    const consentUrl = new URL(authorized.headers.get('location') ?? '', baseUrl)

    const consent = yield* respond(
      new Request(`${baseUrl}/v1/auth/oauth2/consent`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: encodeUnknownJsonStringSync({ accept: true, oauth_query: consentUrl.searchParams.toString() })
      }),
      auth
    )

    const { url } = yield* bodyOf(ConsentBody, consent)

    const token = yield* postToken(auth, {
      grant_type: 'authorization_code',
      client_id: cliOauthClientId,
      redirect_uri: redirectUri,
      code: new URL(url).searchParams.get('code') ?? '',
      code_verifier: verifier
    })

    return yield* bodyOf(TokenBody, token)
  })

const refresh = (auth: Auth, refreshToken: string) =>
  Effect.gen(function* () {
    const response = yield* postToken(auth, {
      grant_type: 'refresh_token',
      client_id: cliOauthClientId,
      refresh_token: refreshToken
    })

    return {
      status: response.status,
      body: response.ok ? yield* bodyOf(Schema.Unknown, response) : undefined
    }
  })

const rotatedToken = (rotated: { readonly body: unknown }) =>
  Schema.decodeUnknownEffect(TokenBody)(rotated.body).pipe(
    Effect.map(body => body.refresh_token),
    Effect.orDie
  )

contract('refreshing a CLI login', () => {
  it.live('answers a replay inside the reuse interval as before, and the login lives on', () =>
    boot(
      Effect.gen(function* () {
        const { auth } = yield* BetterAuthService
        const { refresh_token: first } = yield* logIn(auth)

        const rotated = yield* refresh(auth, first)
        const replayed = yield* refresh(auth, first)

        expect(rotated.status).toBe(200)
        expect(replayed.status).toBe(200)
        expect(yield* rotatedToken(replayed)).toBe(yield* rotatedToken(rotated))

        const second = yield* rotatedToken(rotated)
        const next = yield* refresh(auth, second)

        expect(next.status).toBe(200)
        expect(yield* rotatedToken(next)).not.toBe(second)
      })
    )
  )

  it.live('still revokes the login when a rotated token comes back after the reuse interval', () =>
    Effect.acquireUseRelease(
      Effect.sync(() => createBetterAuthDb(testPostgresUrl ?? 'postgres://unused')),
      db =>
        boot(
          Effect.gen(function* () {
            const { auth } = yield* BetterAuthService
            const { refresh_token: first } = yield* logIn(auth)
            const rotated = yield* refresh(auth, first)

            yield* Effect.promise(() =>
              db
                .update(oauthRefreshTokens)
                .set({ rotationReplayExpiresAt: sql`now() - interval '1 second'` })
                .where(eq(oauthRefreshTokens.clientId, cliOauthClientId))
            )

            expect((yield* refresh(auth, first)).status).toBe(400)
            expect((yield* refresh(auth, yield* rotatedToken(rotated))).status).toBe(400)
          })
        ),
      db => Effect.promise(() => db.$client.end())
    )
  )
})
