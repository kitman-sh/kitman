import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261027160022_task_asset_upload_expiry'

contract('Task asset upload expiry migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('keeps every older Task asset counted as uploadable for as long as any upload URL can live', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        // The asset's Task is not what the migration reads, so its foreign keys are not seeded.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SET LOCAL session_replication_role = replica`
            yield* sql`INSERT INTO task_assets (id, workspace_id, task_id, bucket, object_key, filename, content_type, byte_size, checksum_sha256, status, created_by_actor_type, created_by_actor_id, deleted_at, created_at, updated_at) VALUES
              ('pending', 'acme', 'task', 'bucket', 'acme/task/pending', 'a.png', 'image/png', 1, 'x', 'pending', 'user', 'u', NULL, '2026-10-20 10:00', now()),
              ('deleted', 'acme', 'task', 'bucket', 'acme/task/deleted', 'b.png', 'image/png', 1, 'x', 'deleted', 'user', 'u', '2026-10-20 10:05', '2026-10-20 10:00', now())`
          })
        )

        yield* (yield* Migrations).apply(migration)

        expect(
          yield* sql<{ readonly id: string; readonly expires: string }>`
            SELECT id, to_char(upload_expires_at, 'YYYY-MM-DD HH24:MI') AS expires FROM task_assets ORDER BY id`
        ).toEqual([
          { id: 'deleted', expires: '2026-10-27 10:00' },
          { id: 'pending', expires: '2026-10-27 10:00' }
        ])

        const unrecorded = yield* Effect.flip(sql`UPDATE task_assets SET upload_expires_at = NULL WHERE id = 'pending'`)

        expect(unrecorded).toMatchObject({ cause: { cause: { code: '23502' } } })
      })
    )
  })
})
