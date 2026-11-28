import { createId } from '@kitman/core'
import { oauthClients } from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { describe, expect, it } from '@effect/vitest'
import { AppConfig } from '../infra/config'
import { BetterAuthLive, createBetterAuthDb } from './auth'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const cliOauthClientId = `cli-${createId().slice(0, 12)}`

const boot = Effect.void.pipe(
  Effect.provide(
    BetterAuthLive.pipe(
      Layer.provide(
        Layer.succeed(
          AppConfig,
          AppConfig.of({
            postgresUrl: Redacted.make(testPostgresUrl ?? 'postgres://unused'),
            betterAuthSecret: Redacted.make(testBetterAuthSecret),
            betterAuthUrl: 'http://localhost:3000',
            cliOauthClientId,
            corsOrigins: [],
            port: 3000
          })
        )
      )
    )
  )
)

contract('CLI OAuth client at boot', () => {
  it.live('creates the client, leaves a current one unwritten, and repairs a drifted one', () =>
    Effect.acquireUseRelease(
      Effect.sync(() => createBetterAuthDb(testPostgresUrl ?? 'postgres://unused')),
      db =>
        Effect.gen(function* () {
          const row = () =>
            Effect.promise(() => db.select().from(oauthClients).where(eq(oauthClients.clientId, cliOauthClientId)))

          yield* boot

          const [created] = yield* row()

          expect(created).toMatchObject({ name: 'Kitman CLI', public: true })

          yield* boot

          expect((yield* row())[0]?.updatedAt).toEqual(created?.updatedAt)

          yield* Effect.promise(() =>
            db
              .update(oauthClients)
              .set({ name: 'stale', scopes: ['openid'] })
              .where(eq(oauthClients.clientId, cliOauthClientId))
          )

          yield* boot

          expect((yield* row())[0]).toMatchObject({
            name: 'Kitman CLI',
            scopes: ['openid', 'profile', 'email', 'offline_access', 'kitman:cli']
          })
        }),
      db =>
        Effect.promise(() => db.delete(oauthClients).where(eq(oauthClients.clientId, cliOauthClientId))).pipe(
          Effect.andThen(Effect.promise(() => db.$client.end()))
        )
    )
  )
})
