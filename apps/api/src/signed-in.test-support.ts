import { KitmanDb } from '@kitman/application'
import { createId } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { members, organizations } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { BetterAuthService } from './auth/auth'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'

export const apiOrigin = 'http://localhost:3000'

export type SignedIn = { readonly id: string; readonly email: string; readonly cookie: string }

type Call = {
  readonly cookie?: string
  readonly bearer?: string
  readonly headers?: Record<string, string>
  readonly body?: JsonValue
  readonly form?: Record<string, string>
}

const SignedUp = Schema.Struct({ user: Schema.Struct({ id: Schema.String }) })

const headersOf = (call: Call) => ({
  ...(call.cookie === undefined ? undefined : { cookie: call.cookie, origin: apiOrigin }),
  ...(call.bearer === undefined ? undefined : { authorization: `Bearer ${call.bearer}` }),
  ...(call.body === undefined ? undefined : { 'content-type': 'application/json' }),
  ...(call.form === undefined ? undefined : { 'content-type': 'application/x-www-form-urlencoded' }),
  ...call.headers
})

const bodyOf = (call: Call) => {
  if (call.body !== undefined) return encodeJsonStringSync(call.body)

  return call.form === undefined ? null : new URLSearchParams(call.form).toString()
}

/** The whole API on real Postgres, with real sign-in: people call it with the cookie their browser would hold. */
export const signedInApp = (settings: Record<string, string> = {}) => {
  const id = createId().toLowerCase()

  const runtime = ManagedRuntime.make(
    Layer.merge(AppLayer, AppConfigLive).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
            BETTER_AUTH_SECRET: testBetterAuthSecret,
            BETTER_AUTH_URL: apiOrigin,
            KITMAN_ENABLE_PASSWORD_SIGN_UP: 'true',
            KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
            KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`,
            ...settings
          })
        )
      )
    )
  )

  type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

  const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

  const started = Effect.runSync(
    Effect.cached(
      inApp(
        Effect.gen(function* () {
          const context = yield* Effect.context<never>()
          const { auth } = yield* BetterAuthService

          return yield* createApp({ context, config: yield* AppConfig, auth })
        })
      )
    )
  )

  const call = (method: string, path: string, options: Call = {}) =>
    Effect.gen(function* () {
      const app = yield* started

      const request = new Request(new URL(path, apiOrigin), {
        method,
        headers: headersOf(options),
        body: bodyOf(options)
      })

      return yield* Effect.promise(() => app.handle(request))
    })

  const person = (name: string) =>
    Effect.gen(function* () {
      const email = `${name}-${id}@example.test`

      const response = yield* call('POST', '/v1/auth/sign-up/email', {
        body: { email, password: 'correct-horse-battery', name }
      })

      const { user } = yield* Effect.promise(() => response.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(SignedUp)),
        Effect.orDie
      )

      return {
        id: user.id,
        email,
        cookie: response.headers
          .getSetCookie()
          .map(value => value.split(';')[0])
          .join('; ')
      } satisfies SignedIn
    })

  const db = <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(Effect.flatMap(KitmanDb, use))

  /** A Workspace with these people in it. */
  const workspace = (people: Readonly<Record<'owner' | 'admin' | 'member', SignedIn | undefined>>) =>
    Effect.gen(function* () {
      const workspaceId = createId()
      const createdAt = yield* currentDate

      yield* db(db =>
        db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId.toLowerCase(), createdAt })
      )

      for (const role of ['owner', 'admin', 'member'] as const) {
        const signedIn = people[role]

        if (signedIn !== undefined)
          yield* db(db =>
            db
              .insert(members)
              .values({ id: createId(), organizationId: workspaceId, userId: signedIn.id, role, createdAt })
          )
      }

      return workspaceId
    })

  return { id, call, person, workspace, db, inApp, dispose: () => runtime.dispose() }
}

export const jsonOf = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, response: Response) =>
  Effect.promise(() => response.json()).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)), Effect.orDie)
