import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261130084116_release_squashed'

contract('When a ChangeRequest merged', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('is when Kitman first received that it had, not the time of a check that says nothing of it', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('pil', 'Initech', 'acme', now())`
        yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch) VALUES
        ('platform', 'acme', 'pil', 'gitlab', 'gitlab.com', 'acme', 'platform', 'master')`
        yield* sql`INSERT INTO change_requests (id, workspace_id, team_id, repo_binding_id, provider, host, owner, repository_name, provider_repository_id, url, external_id, title, source_branch, target_branch, status, last_observed_at, created_by_actor_type, created_by_actor_id, created_at, updated_at)
        SELECT id, 'acme', 'pil', 'platform', 'gitlab', 'gitlab.com', 'acme', 'platform', '1', 'https://gitlab.com/' || id, id, 'Title', 'source', 'master', status, now(), 'human', 'ada', '2026-11-01', '2026-11-09'
        FROM (VALUES ('observed', 'merged'), ('unobserved', 'merged'), ('open', 'open')) AS changed(id, status)`
        yield* sql`INSERT INTO change_request_observations (id, workspace_id, team_id, change_request_id, status, draft, safe_evidence_json, observed_at, created_at) VALUES
        ('opened', 'acme', 'pil', 'observed', 'open', false, '{"event":"change_request_opened"}', '2026-11-01', '2026-11-01'),
        ('merged', 'acme', 'pil', 'observed', 'merged', false, '{"event":"change_request_merged"}', '2026-11-05', '2026-11-05'),
        ('late', 'acme', 'pil', 'observed', 'merged', false, '{"event":"change_request_checks_changed","late":true}', '2026-11-02', '2026-11-06')`

        yield* (yield* Migrations).apply(migration)

        const merged = sql`SELECT id, merged_at::date::text AS merged FROM change_requests ORDER BY id`

        expect(yield* merged).toEqual([
          { id: 'observed', merged: '2026-11-05' },
          { id: 'open', merged: null },
          { id: 'unobserved', merged: '2026-11-09' }
        ])

        // A forge that says when it merged corrects it.
        yield* sql`UPDATE change_requests SET merged_at = '2026-11-04' WHERE id = 'observed'`
        expect(yield* merged).toContainEqual({ id: 'observed', merged: '2026-11-04' })
      })
    )
  })
})
