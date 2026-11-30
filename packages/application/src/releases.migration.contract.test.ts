import { PgClient } from '@effect/sql-pg'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { databaseBefore, Migrations } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as ManagedRuntime from 'effect/ManagedRuntime'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const cutover = '20261130084116_release_squashed'

/** A Release Run that tagged v1.2.0-rc.1 and failed a second tag, and a Run that tagged nothing. */
const earlier = `
INSERT INTO organizations (id, name, slug, created_at) VALUES ('workspace', 'Workspace', 'workspace', now());
INSERT INTO teams (id, name, organization_id, created_at) VALUES ('team', 'Team', 'workspace', now());
INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch) VALUES ('repo', 'workspace', 'team', 'gitlab', 'gitlab.com', 'acme', 'platform', 'main');
INSERT INTO runs (id, workspace_id, loop_id, status, trigger_json, state_json, resource_version, claimable, repo_binding_id, base_branch) VALUES ('release-run', 'workspace', 'release', 'completed', '{}', '{}', 1, false, 'repo', 'release/1.x');
INSERT INTO runs (id, workspace_id, loop_id, status, trigger_json, state_json, resource_version, claimable, repo_binding_id) VALUES ('build-run', 'workspace', 'build', 'completed', '{}', '{}', 1, false, 'repo');
INSERT INTO run_journal_activities (run_id, name, attempt, exit_json) VALUES ('release-run', 'release/tag', 1, '{"_tag":"Success","value":{"tag":"v1.2.0-rc.1","revision":"abc1234","url":"https://gitlab.com/acme/platform/-/releases/v1.2.0-rc.1"}}');
INSERT INTO run_journal_activities (run_id, name, attempt, exit_json) VALUES ('release-run', 'release/tag:2', 1, '{"_tag":"Failure","cause":[]}');
INSERT INTO run_journal_activities (run_id, name, attempt, exit_json) VALUES ('build-run', 'change_request/deliver', 1, '{"_tag":"Success","value":{"tag":"v9.0.0","revision":"def5678"}}');
INSERT INTO run_artifacts (id, workspace_id, run_id, root_run_id, step, kind, title, text, data_json) VALUES ('notes', 'workspace', 'release-run', 'release-run', 'notes', 'release_notes', 'Release v1.2.0-rc.1', '- Faster totals', '{"tag":"v1.2.0-rc.1"}');
`

contract('the Releases migration', () => {
  // A database migrated to just before it, cloned from the test server's saved copy rather than replayed.
  const runtime = ManagedRuntime.make(databaseBefore(cutover))

  const run = <A, E>(effect: Effect.Effect<A, E, PgClient.PgClient | Migrations>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const query = (text: string) => run(Effect.flatMap(PgClient.PgClient, sql => sql.unsafe(text)))

  // The pooled client prepares each query, so the rows go in one statement at a time.
  beforeAll(
    () =>
      Effect.runPromise(
        Effect.forEach(
          earlier.split(';\n').filter(statement => statement.trim().length > 0),
          statement => query(statement),
          { discard: true }
        )
      ),
    300_000
  )

  afterAll(() => runtime.dispose(), 60_000)

  it.live('fills in each tag a Run cut before Kitman kept Releases, from its Run, announcing none', () =>
    Effect.gen(function* () {
      yield* run(Effect.flatMap(Migrations, migrations => migrations.apply(cutover)))

      expect(
        yield* query(
          `SELECT team_id, repo_binding_id, tag, version, prerelease, revision, branch, previous_tag, previous_known, title, notes, url, run_id, source, state, announced_at IS NOT NULL AS announced FROM releases`
        )
      ).toEqual([
        {
          team_id: 'team',
          repo_binding_id: 'repo',
          tag: 'v1.2.0-rc.1',
          version: '1.2.0-rc.1',
          prerelease: true,
          revision: 'abc1234',
          branch: 'release/1.x',
          previous_tag: null,
          previous_known: false,
          title: 'Release v1.2.0-rc.1',
          notes: '- Faster totals',
          url: 'https://gitlab.com/acme/platform/-/releases/v1.2.0-rc.1',
          run_id: 'release-run',
          source: 'run',
          state: 'pending',
          announced: true
        }
      ])
    })
  )
})
