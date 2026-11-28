import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261109143632_migrate_shipped_runs_to_workspace'

contract('Shipped Run migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('moves shipped Runs and Kit pins to the Workspace without changing pinned code or execution state', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        const pins = [
          { name: '@acme/team', version: '1.0.0', setupDigest: 'a'.repeat(64), layer: 'team' },
          { name: '@kitman-sh/loops', version: '2.0.0', setupDigest: 'b'.repeat(64), layer: 'shipped' }
        ]

        yield* sql`INSERT INTO kit_bundles (digest, bundle) VALUES (${'c'.repeat(64)}, decode('00', 'hex'))`
        yield* sql`INSERT INTO runs
          (id, workspace_id, loop_id, loop_layer, status, trigger_json, state_json, kit_version_id, kit_bundle_digest, kit_pins, output_json, resource_version, claimable)
          VALUES
          ('old-running', 'acme', 'build', 'shipped', 'running', '{"event":"manual"}', '{"journal":"kept"}', 'old-version', ${'c'.repeat(64)}, ${sql.json(pins)}, NULL, 1, false),
          ('old-completed', 'acme', 'build', 'shipped', 'completed', '{}', '{}', NULL, NULL, NULL, '{"result":"kept"}', 1, false),
          ('current', 'acme', 'build', 'team', 'pending', '{}', '{}', NULL, NULL, ${sql.json(pins)}, NULL, 1, false),
          ('workspace', 'acme', 'build', 'workspace', 'pending', '{}', '{}', NULL, NULL, '[]', NULL, 1, false),
          ('unset', 'acme', 'build', NULL, 'completed', '{}', '{}', NULL, NULL, NULL, NULL, 1, false)`

        const before = yield* sql`SELECT * FROM runs ORDER BY id`

        yield* (yield* Migrations).apply(migration)

        const after = yield* sql`SELECT * FROM runs ORDER BY id`
        const migratedPins = pins.map(pin => ({ ...pin, layer: pin.layer === 'shipped' ? 'workspace' : pin.layer }))

        expect(after).toEqual(
          before.map(row => ({
            ...row,
            loop_layer: row.loop_layer === 'shipped' ? 'workspace' : row.loop_layer,
            kit_pins: row.kit_pins === null || row.id === 'workspace' ? row.kit_pins : migratedPins
          }))
        )

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT * FROM runs ORDER BY id`).toEqual(after)
      })
    )
  })
})
