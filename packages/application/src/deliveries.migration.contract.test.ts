import { PgClient } from '@effect/sql-pg'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { databaseBefore, Migrations } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as ManagedRuntime from 'effect/ManagedRuntime'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const cutover = '20261130084116_release_squashed'

const changeRequest = (id: string, status: string) =>
  `INSERT INTO change_requests (id, workspace_id, repo_binding_id, provider, host, owner, repository_name, provider_repository_id, url, external_id, title, source_branch, target_branch, status, last_observed_at, created_at, created_by_actor_type, created_by_actor_id) VALUES ('${id}', 'workspace', 'repo', 'gitlab', 'gitlab.com', 'acme', 'platform', 'acme/platform', 'https://gitlab.com/acme/platform', '${id}', '${id}', '${id}', 'main', '${status}', '2026-11-09', '2026-11-01', 'agent', 'run:build')`

const observed = (id: string, status: string, day: number, evidence = '{"event":"change_request_updated"}') =>
  `INSERT INTO change_request_observations (id, workspace_id, change_request_id, status, draft, safe_evidence_json, observed_at) VALUES ('${id}-${status}-${day}', 'workspace', '${id}', '${status}', false, '${evidence}', '2026-11-0${day}')`

/** Merged on the 3rd; first seen merged, with a report since or a late one from before; merged unreported; and open, reported so or never. */
const earlier = [
  `INSERT INTO organizations (id, name, slug, created_at) VALUES ('workspace', 'Workspace', 'workspace', now())`,
  `INSERT INTO repo_bindings (id, workspace_id, provider, host, owner, name, default_target_branch) VALUES ('repo', 'workspace', 'gitlab', 'gitlab.com', 'acme', 'platform', 'main')`,
  changeRequest('seen', 'merged'),
  observed('seen', 'open', 2),
  observed('seen', 'merged', 3),
  changeRequest('unseen', 'merged'),
  observed('unseen', 'merged', 3),
  observed('unseen', 'open', 4),
  changeRequest('late', 'merged'),
  observed('late', 'merged', 3),
  observed('late', 'open', 2, '{"event":"change_request_updated","late":true}'),
  changeRequest('unreported', 'merged'),
  observed('unreported', 'draft', 2),
  changeRequest('open', 'open'),
  observed('open', 'open', 2),
  changeRequest('unobserved', 'open')
]

contract('the ChangeRequest deliveries migration', () => {
  const runtime = ManagedRuntime.make(databaseBefore(cutover))

  const run = <A, E>(effect: Effect.Effect<A, E, PgClient.PgClient | Migrations>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const query = (text: string) => run(Effect.flatMap(PgClient.PgClient, sql => sql.unsafe(text)))

  // The pooled client prepares each query, so the rows go in one statement at a time.
  beforeAll(() => Effect.runPromise(Effect.forEach(earlier, statement => query(statement), { discard: true })), 300_000)

  afterAll(() => runtime.dispose(), 60_000)

  it.live(
    'bounds when each ChangeRequest seen unmerged merged by when Kitman recorded it, not by a later report that kept its status',
    () =>
      Effect.gen(function* () {
        yield* run(Effect.flatMap(Migrations, migrations => migrations.apply(cutover)))

        expect(
          yield* query(`SELECT id, merged_after::date::text AS merged_after FROM change_requests ORDER BY id`)
        ).toEqual([
          { id: 'late', merged_after: null },
          { id: 'open', merged_after: '2026-11-01' },
          { id: 'seen', merged_after: '2026-11-01' },
          { id: 'unobserved', merged_after: '2026-11-01' },
          { id: 'unreported', merged_after: '2026-11-01' },
          { id: 'unseen', merged_after: null }
        ])
      })
  )
})
