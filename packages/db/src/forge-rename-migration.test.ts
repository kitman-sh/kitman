import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261027160300_call_code_hosts_forges'

contract('Code host to Forge migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect("renames the CA variable a ForgeConnection's TLS policy names, and nothing else in its settings", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO integrations (id, workspace_id, provider, connection_key, settings_json) VALUES
          ('internal', 'acme', 'gitlab', 'gitlab.internal.example', ${sql.json({
            host: 'gitlab.internal.example',
            authKind: 'gitlab_personal_access_token',
            tls: { customCaRef: 'KITMAN_CODE_HOST_CA_INTERNAL' }
          })}),
          ('public', 'acme', 'gitlab', 'gitlab.com', ${sql.json({ host: 'gitlab.com', authKind: 'gitlab_personal_access_token' })})`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, settings_json FROM integrations ORDER BY id`).toEqual([
          {
            id: 'internal',
            settings_json: {
              host: 'gitlab.internal.example',
              authKind: 'gitlab_personal_access_token',
              tls: { customCaRef: 'KITMAN_FORGE_CA_INTERNAL' }
            }
          },
          { id: 'public', settings_json: { host: 'gitlab.com', authKind: 'gitlab_personal_access_token' } }
        ])
      })
    )
  })
})
