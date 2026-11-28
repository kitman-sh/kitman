import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261107090000_merge_change_requests_into_their_forge_twins'

contract('Merging ChangeRequests into their forge twins', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('folds a path row into its numeric twin, keeps what hangs off it, and repairs one with no twin', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES
        ('pil', 'Acme', 'acme', now()), ('kit', 'Kitman', 'acme', now())`
        yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch) VALUES
        ('platform', 'acme', 'pil', 'gitlab', 'gitlab.com', 'acme/kitman', 'platform', 'master'),
        ('quiet', 'acme', 'pil', 'gitlab', 'gitlab.com', 'acme', 'quiet', 'master')`

        const changeRequest = (
          id: string,
          binding: string,
          team: string,
          repository: readonly [owner: string, name: string, id: string],
          number: string,
          status: string,
          creator: readonly [type: string, id: string],
          createdAt: string
        ) =>
          sql`INSERT INTO change_requests (id, workspace_id, team_id, repo_binding_id, provider, host, owner, repository_name, provider_repository_id, url, external_id, title, source_branch, target_branch, status, last_observed_at, created_by_actor_type, created_by_actor_id, created_at, updated_at)
          VALUES (${id}, 'acme', ${team}, ${binding}, 'gitlab', 'gitlab.com', ${repository[0]}, ${repository[1]}, ${repository[2]}, ${`https://gitlab.com/${number}`}, ${number}, 'Title', 'source', 'master', ${status}, now(), ${creator[0]}, ${creator[1]}, ${createdAt}, ${createdAt})`

        const platform = ['acme/kitman', 'platform'] as const
        const byPath = [...platform, 'acme/kitman/platform'] as const
        const byId = [...platform, '82188766'] as const
        yield* changeRequest('run-547', 'platform', 'pil', byPath, '547', 'open', ['agent', 'run:build'], '2026-11-06')
        yield* changeRequest(
          'hook-547',
          'platform',
          'kit',
          byId,
          '547',
          'merged',
          ['human', 'provider:gitlab'],
          '2026-11-07'
        )
        yield* changeRequest('run-600', 'platform', 'pil', byPath, '600', 'open', ['agent', 'run:other'], '2026-11-06')
        yield* changeRequest(
          'quiet-1',
          'quiet',
          'pil',
          ['acme', 'quiet', 'acme/quiet'],
          '1',
          'open',
          ['agent', 'run:quiet'],
          '2026-11-06'
        )

        yield* sql`INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test')`
        yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id) VALUES ('kit', 'acme', 'KIT', 'kit-backlog')`
        yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES ('kit-backlog', 'kit', 'Backlog', 'backlog', 0, '#95a2b3')`
        yield* sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, type_id, state_id, state_category, creator_actor_type, creator_actor_id, origin_json, sort_key)
        SELECT task.id, 'acme', 'kit', task.number, 'KIT-' || task.number, task.id, (SELECT id FROM task_types WHERE workspace_id = 'acme' AND is_default),
          'kit-backlog', 'backlog', 'human', 'ada', '{"kind":"manual"}', task.number::text
        FROM (VALUES ('both', 1), ('run-only', 2)) AS task(id, number)`
        yield* sql`INSERT INTO change_request_tasks (change_request_id, task_id, workspace_id, linked_by_actor_type, linked_by_actor_id, unlinked_at) VALUES
        ('run-547', 'both', 'acme', 'agent', 'run:build', '2026-11-06'),
        ('run-547', 'run-only', 'acme', 'agent', 'run:build', NULL),
        ('hook-547', 'both', 'acme', 'human', 'provider:gitlab', NULL)`

        yield* sql`INSERT INTO change_request_observations (id, workspace_id, team_id, change_request_id, status, draft, observed_at)
        VALUES ('seen', 'acme', 'pil', 'run-547', 'open', false, now())`
        yield* sql`INSERT INTO change_request_reviews (id, workspace_id, team_id, change_request_id, outcome, summary)
        VALUES ('reviewed', 'acme', 'pil', 'run-547', 'approved', 'Good')`

        yield* sql`INSERT INTO runs (id, workspace_id, loop_id, status, trigger_json, state_json, input_json, resource_version, claimable, supersedes_change_request_id) VALUES
        ('live', 'acme', 'build', 'running', '{"event":"manual"}', '{}', '{"changeRequestId":"run-547"}', 1, false, 'run-547'),
        ('done', 'acme', 'build', 'completed', '{"event":"manual"}', '{}', '{"changeRequestId":"run-547"}', 1, false, NULL)`
        yield* sql`INSERT INTO run_journal_activities (run_id, name, attempt, exit_json) VALUES
        ('live', 'open', 1, '{"id":"run-547"}'), ('done', 'open', 1, '{"id":"run-547"}')`
        yield* sql`INSERT INTO run_event_waits (run_id, deferred_name, step, event_type, filter_json, started_at, timeout_at)
        VALUES ('live', 'merged', 'merged', 'change_request.merged', '{"changeRequestId":"run-547"}', now(), now() + interval '1 day')`

        yield* (yield* Migrations).apply(migration)

        expect(
          yield* sql`SELECT id, team_id, provider_repository_id, status, created_by_actor_type, created_by_actor_id, created_at::date::text AS created
          FROM change_requests ORDER BY id`
        ).toEqual([
          {
            id: 'hook-547',
            team_id: 'kit',
            provider_repository_id: '82188766',
            status: 'merged',
            created_by_actor_type: 'agent',
            created_by_actor_id: 'run:build',
            created: '2026-11-06'
          },
          {
            id: 'quiet-1',
            team_id: 'pil',
            provider_repository_id: 'acme/quiet',
            status: 'open',
            created_by_actor_type: 'agent',
            created_by_actor_id: 'run:quiet',
            created: '2026-11-06'
          },
          {
            id: 'run-600',
            team_id: 'pil',
            provider_repository_id: '82188766',
            status: 'open',
            created_by_actor_type: 'agent',
            created_by_actor_id: 'run:other',
            created: '2026-11-06'
          }
        ])

        expect(
          yield* sql`SELECT change_request_id, task_id, unlinked_at IS NOT NULL AS unlinked FROM change_request_tasks ORDER BY task_id`
        ).toEqual([
          { change_request_id: 'hook-547', task_id: 'both', unlinked: true },
          { change_request_id: 'hook-547', task_id: 'run-only', unlinked: false }
        ])

        expect(yield* sql`SELECT change_request_id, team_id FROM change_request_observations`).toEqual([
          { change_request_id: 'hook-547', team_id: 'kit' }
        ])
        expect(yield* sql`SELECT change_request_id, team_id FROM change_request_reviews`).toEqual([
          { change_request_id: 'hook-547', team_id: 'kit' }
        ])
        expect(yield* sql`SELECT id, supersedes_change_request_id, input_json FROM runs ORDER BY id`).toEqual([
          { id: 'done', supersedes_change_request_id: null, input_json: { changeRequestId: 'run-547' } },
          { id: 'live', supersedes_change_request_id: 'hook-547', input_json: { changeRequestId: 'hook-547' } }
        ])
        expect(yield* sql`SELECT run_id, exit_json FROM run_journal_activities ORDER BY run_id`).toEqual([
          { run_id: 'done', exit_json: { id: 'run-547' } },
          { run_id: 'live', exit_json: { id: 'hook-547' } }
        ])
        expect(yield* sql`SELECT filter_json FROM run_event_waits`).toEqual([
          { filter_json: { changeRequestId: 'hook-547' } }
        ])
      })
    )
  })
})
