import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261208194035_kit_versions_read_mission'

const loop = (id: string, capabilities: readonly string[], ownCapabilities?: readonly string[]) => ({
  id,
  title: id,
  capabilities,
  ...(ownCapabilities === undefined ? undefined : { ownCapabilities })
})

const preRename = {
  loops: [
    loop('mission-update', ['read_project', 'agent_work', 'draft_update']),
    loop('build', ['agent_work', 'read_project', 'call'], ['agent_work', 'read_project']),
    loop('review', ['agent_work'])
  ],
  agents: {}
}

const renamed = {
  loops: [
    loop('mission-update', ['read_mission', 'agent_work', 'draft_update']),
    loop('build', ['agent_work', 'read_mission', 'call'], ['agent_work', 'read_mission']),
    loop('review', ['agent_work'])
  ],
  agents: {}
}

const untouched = { loops: [loop('review', ['agent_work'], [])], agents: {} }

contract('renaming read_project in stored Kit versions', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect("renames it in every Loop's capabilities and own capabilities, and changes nothing once done", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const migrations = yield* Migrations

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO kit_bundles (digest, bundle) VALUES (${'a'.repeat(64)}, '\\x00')`
        yield* sql`INSERT INTO kits (id, workspace_id, name, layer, source) VALUES ('kit', 'acme', '@acme/kit', 'workspace', 'npm')`

        for (const [id, number, status, declarations] of [
          ['pre-rename-superseded', 1, 'superseded', preRename],
          ['pre-rename-current', 2, 'current', preRename],
          ['already-renamed', 3, 'superseded', renamed],
          ['without-the-capability', 4, 'superseded', untouched]
        ] as const)
          yield* sql`INSERT INTO kit_versions (id, kit_id, number, bundle_digest, declarations_json, protocol_version, clean, deployed_by_actor_type, deployed_by_actor_id, deployed_at, status)
            VALUES (${id}, 'kit', ${number}, ${'a'.repeat(64)}, ${sql.json(declarations)}, 1, true, 'human', 'owner', now(), ${status})`

        const stored = sql<{
          readonly id: string
          readonly declarations: unknown
        }>`SELECT id, declarations_json AS declarations FROM kit_versions ORDER BY id`

        yield* migrations.apply(migration)

        const migrated = yield* stored

        expect(migrated).toEqual([
          { id: 'already-renamed', declarations: renamed },
          { id: 'pre-rename-current', declarations: renamed },
          { id: 'pre-rename-superseded', declarations: renamed },
          { id: 'without-the-capability', declarations: untouched }
        ])

        yield* migrations.apply(migration)

        expect(yield* stored).toEqual(migrated)
      })
    )
  })
})
