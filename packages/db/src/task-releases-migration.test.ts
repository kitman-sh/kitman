import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261208033044_task_releases'

contract('Task releases at migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('backfills one row for each Task released then, from the full Release that made it so', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('pil', 'Initech', 'acme', now())`
        yield* sql`INSERT INTO visions (id, workspace_id, name, status, created_at, updated_at) VALUES ('vision', 'acme', 'Vision', 'active', now(), now())`
        yield* sql`INSERT INTO missions (id, workspace_id, name, status, vision_id, created_at, updated_at) VALUES ('mission', 'acme', 'Mission', 'active', 'vision', now(), now())`
        yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch) VALUES
        ('platform', 'acme', 'pil', 'gitlab', 'gitlab.com', 'acme', 'platform', 'master')`
        yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id) VALUES ('pil', 'acme', 'PIL', 'pil-backlog')`
        yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES ('pil-backlog', 'pil', 'Backlog', 'backlog', 0, '#95a2b3')`
        yield* sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, type_id, state_id, state_category, creator_actor_type, creator_actor_id, origin_json, sort_key, mission_id)
        SELECT id, 'acme', 'pil', number, upper(id), id, (SELECT id FROM task_types WHERE workspace_id = 'acme' ORDER BY position LIMIT 1), 'pil-backlog', 'backlog', 'human', 'ada', '{"kind":"manual"}', id, mission
        FROM (VALUES ('shipped', 1, 'mission'), ('prereleased', 2, NULL), ('spanning', 3, NULL)) AS t(id, number, mission)`
        yield* sql`INSERT INTO change_requests (id, workspace_id, team_id, repo_binding_id, provider, host, owner, repository_name, provider_repository_id, url, external_id, title, source_branch, target_branch, status, merge_revision, last_observed_at, created_by_actor_type, created_by_actor_id, created_at, updated_at)
        SELECT id, 'acme', 'pil', 'platform', 'gitlab', 'gitlab.com', 'acme', 'platform', '1', 'https://gitlab.com/' || id, id, 'Title', id, 'master', 'merged', revision, now(), 'human', 'ada', now(), now()
        FROM (VALUES ('first', 'c1'), ('second', 'c2'), ('rc', 'c3'), ('unreleased', 'c4')) AS changed(id, revision)`
        yield* sql`INSERT INTO change_request_tasks (change_request_id, task_id, workspace_id, linked_by_actor_type, linked_by_actor_id, created_at, updated_at) VALUES
        ('first', 'shipped', 'acme', 'human', 'ada', now(), now()),
        ('second', 'shipped', 'acme', 'human', 'ada', now(), now()),
        ('rc', 'prereleased', 'acme', 'human', 'ada', now(), now()),
        ('first', 'spanning', 'acme', 'human', 'ada', now(), now()),
        ('unreleased', 'spanning', 'acme', 'human', 'ada', now(), now())`
        yield* sql`INSERT INTO releases (id, workspace_id, team_id, repo_binding_id, tag, version, prerelease, source, state, published_at, created_at, updated_at)
        SELECT id, 'acme', 'pil', 'platform', tag, tag, prerelease, 'forge', 'read', published::timestamp, now(), now()
        FROM (VALUES ('v1', '1.0.0', false, '2026-11-01'), ('v2', '1.1.0', false, '2026-11-05'), ('v3rc', '1.2.0-rc.1', true, '2026-11-06'), ('v3', '1.2.0', false, '2026-11-07'))
        AS r(id, tag, prerelease, published)`
        yield* sql`INSERT INTO release_commits (release_id, revision) VALUES ('v1', 'c1'), ('v2', 'c2'), ('v3rc', 'c3'), ('v3', 'c2')`

        yield* (yield* Migrations).apply(migration)

        expect(
          yield* sql`SELECT task_id, mission_id, vision_id, release_id, release_tag, released_at::date::text AS released, reverted_at, backfilled FROM task_releases ORDER BY task_id`
        ).toEqual([
          {
            task_id: 'shipped',
            mission_id: 'mission',
            vision_id: 'vision',
            release_id: 'v2',
            release_tag: '1.1.0',
            released: '2026-11-05',
            reverted_at: null,
            backfilled: true
          }
        ])
      })
    )
  })
})
