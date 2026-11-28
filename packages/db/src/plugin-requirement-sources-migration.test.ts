import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261020165612_plugin_requirement_sources'

/** The Ponytail fragment this migration writes, as the catalog stood when it shipped. */
const migratedPonytail = {
  plugins: [
    {
      name: 'ponytail',
      policy: 'required',
      sources: [
        { kind: 'package', packageName: '@dietrichgebert/ponytail', version: '4.9.0' },
        {
          kind: 'git',
          url: 'https://github.com/DietrichGebert/ponytail.git',
          ref: '0a4dd63ad4541f4f655c4108a295916f3c1d8fda'
        }
      ]
    }
  ]
}

const ponytail = (source: { readonly packageName: string; readonly version?: string }) => ({
  plugins: [{ name: 'ponytail', policy: 'required', source: { kind: 'package', ...source } }]
})

const reviewPlugin = {
  name: 'review',
  policy: 'recommended',
  source: { kind: 'git', url: 'https://git.example/r.git' }
}

const loggerPlugin = { name: 'logger', policy: 'required', source: { kind: 'package', packageName: 'logger' } }

contract('Plugin requirement sources migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('lists every stored plugin source as sources, and resets seeded Ponytail Kits to the catalog', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        const kits = [
          [
            'kit-engineering-pinned',
            'ponytail',
            ponytail({ packageName: '@dietrichgebert/ponytail', version: '4.9.0' })
          ],
          ['kit-engineering-unversioned', 'ponytail', ponytail({ packageName: '@dietrichgebert/ponytail' })],
          ['kit-custom', 'ponytail', ponytail({ packageName: '@dietrichgebert/ponytail', version: '4.9.0' })],
          ['kit-two-plugins', 'two', { plugins: [reviewPlugin, loggerPlugin], skills: [] }],
          ['kit-no-plugins', 'none', { skills: [{ name: 's', policy: 'required', source: { kind: 'kitman' } }] }]
        ] as const

        for (const [id, slug, environment] of kits)
          yield* sql`INSERT INTO kits (id, workspace_id, name, slug, content_markdown, agent_environment_json, created_at, updated_at)
            VALUES (${id}, ${`workspace-${id}`}, ${id}, ${slug}, '', ${sql.json(environment)}, now(), now())`
        yield* sql`INSERT INTO user_agent_preferences (user_id, agent_environment_json, created_at, updated_at)
          VALUES ('user-1', ${sql.json({ plugins: [loggerPlugin] })}, now(), now())`

        yield* (yield* Migrations).apply(migration)

        const environments = Object.fromEntries(
          (yield* sql<{ readonly id: string; readonly environment: unknown }>`
            SELECT id, agent_environment_json AS environment FROM kits`).map(row => [row.id, row.environment])
        )

        expect(environments['kit-engineering-pinned']).toEqual(migratedPonytail)
        expect(environments['kit-engineering-unversioned']).toEqual(migratedPonytail)
        expect(environments['kit-custom']).toEqual({
          plugins: [
            {
              name: 'ponytail',
              policy: 'required',
              sources: [{ kind: 'package', packageName: '@dietrichgebert/ponytail', version: '4.9.0' }]
            }
          ]
        })
        expect(environments['kit-two-plugins']).toEqual({
          plugins: [
            { name: 'review', policy: 'recommended', sources: [reviewPlugin.source] },
            { name: 'logger', policy: 'required', sources: [loggerPlugin.source] }
          ],
          skills: []
        })
        expect(environments['kit-no-plugins']).toEqual(kits[4][2])
        expect(
          yield* sql<{ readonly environment: unknown }>`
            SELECT agent_environment_json AS environment FROM user_agent_preferences`
        ).toEqual([
          { environment: { plugins: [{ name: 'logger', policy: 'required', sources: [loggerPlugin.source] }] } }
        ])
      })
    )
  })
})
