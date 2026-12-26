import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, migrationNamed, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = await Effect.runPromise(migrationNamed('only_the_cli_client'))

contract('only the CLI client migration', () => {
  layer(databaseBefore(migration))(it => {
    it.effect("removes a person's own client with its tokens and consents, and keeps the CLI's logins", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at) VALUES
          ('ada', 'Ada', 'ada@example.test', true, now(), now()),
          ('eve', 'Eve', 'eve@example.test', true, now(), now())`
        yield* sql`INSERT INTO oauth_clients (id, client_id, redirect_uris, user_id) VALUES
          ('cli', 'kitman-cli', '{http://127.0.0.1/auth/callback}', NULL),
          ('own', 'own-client', '{https://example.test/callback}', 'eve')`

        for (const client of ['kitman-cli', 'own-client']) {
          yield* sql`INSERT INTO oauth_refresh_tokens (id, token, client_id, user_id, expires_at, created_at, scopes)
            VALUES (${client}, ${client}, ${client}, 'ada', now(), now(), '{openid}')`
          yield* sql`INSERT INTO oauth_access_tokens (id, token, client_id, user_id, expires_at, created_at, scopes)
            VALUES (${client}, ${client}, ${client}, 'ada', now(), now(), '{openid}')`
          yield* sql`INSERT INTO oauth_consents (id, client_id, user_id, scopes, created_at, updated_at)
            VALUES (${client}, ${client}, 'ada', '{openid}', now(), now())`
        }

        yield* (yield* Migrations).apply(migration)

        expect(
          yield* sql<{ readonly client: string }>`
            SELECT client_id AS client FROM oauth_clients
            UNION ALL SELECT client_id FROM oauth_refresh_tokens
            UNION ALL SELECT client_id FROM oauth_access_tokens
            UNION ALL SELECT client_id FROM oauth_consents`
        ).toEqual(Array.from({ length: 4 }, () => ({ client: 'kitman-cli' })))
      })
    )
  })
})
