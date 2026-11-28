import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261027160200_call_initiatives_projects'

contract('Initiative to Project migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect('reads an Initiative back as a Project led by its owner, with its Milestones, Tasks and Views', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test')`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at) VALUES ('eng', 'Engineering', 'acme', now(), now())`
        yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id) VALUES ('eng', 'acme', 'ENG', 'eng-backlog')`
        yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES ('eng-backlog', 'eng', 'Backlog', 'backlog', 0, '#95a2b3')`
        yield* sql`INSERT INTO initiatives (id, workspace_id, name, owner_id, status, target_date)
          VALUES ('launch', 'acme', 'Launch', 'ada', 'active', '2026-12-01')`
        yield* sql`INSERT INTO milestones (id, initiative_id, name, position) VALUES ('alpha', 'launch', 'Alpha', 0), ('beta', 'launch', 'Beta', 1)`
        yield* sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, type_id, state_id, state_category,
            creator_actor_type, creator_actor_id, origin_json, sort_key, initiative_id, milestone_id)
          SELECT task.id, 'acme', 'eng', task.number, 'ENG-' || task.number, task.title, (SELECT id FROM task_types WHERE workspace_id = 'acme' AND is_default),
            'eng-backlog', 'backlog', 'human', 'ada', '{"kind":"manual"}', task.number::text, 'launch', task.milestone_id
          FROM (VALUES ('login', 1, 'Login', 'alpha'), ('export', 2, 'Export', null), ('docs', 3, 'Docs', null)) AS task(id, number, title, milestone_id)`
        yield* sql`INSERT INTO applied_task_milestones (task_id, source_kind, source_id, milestone) VALUES ('login', 'run', 'run-1', 'started')`
        yield* sql`INSERT INTO task_history (id, task_id, sequence, event, payload_json, actor_type, actor_id, cause_json, occurred_at)
          VALUES ('login-planned', 'login', 1, 'TaskPlanned', '{"initiativeId": "launch", "milestoneId": "alpha", "previousInitiativeId": "old"}', 'human', 'ada', '{"kind":"direct"}', now())`
        yield* sql`INSERT INTO audit_events (id, workspace_id, actor_type, actor_id, action, entity_type, entity_id)
          VALUES ('launch-created', 'acme', 'human', 'ada', 'initiative.created', 'initiative', 'launch')`
        yield* sql`INSERT INTO saved_views (id, workspace_id, name, scope_kind, query_json, created_by) VALUES ('launch-work', 'acme', 'Launch work', 'workspace',
          ${sql.json({
            filter: {
              match: 'all',
              conditions: [
                { field: 'initiative', op: 'in', value: ['launch', 'none'] },
                { field: 'priority', op: 'in', value: ['high'] }
              ]
            },
            grouping: 'initiative',
            ordering: 'manual',
            layout: 'list',
            includeTriage: false
          })}, 'ada')`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, workspace_id, name, lead_id, status, target_date FROM projects`).toEqual([
          {
            id: 'launch',
            workspace_id: 'acme',
            name: 'Launch',
            lead_id: 'ada',
            status: 'active',
            target_date: '2026-12-01'
          }
        ])
        expect(yield* sql`SELECT id, project_id, position FROM milestones ORDER BY position`).toEqual([
          { id: 'alpha', project_id: 'launch', position: 0 },
          { id: 'beta', project_id: 'launch', position: 1 }
        ])
        expect(yield* sql`SELECT id, project_id, milestone_id FROM tasks ORDER BY number`).toEqual([
          { id: 'login', project_id: 'launch', milestone_id: 'alpha' },
          { id: 'export', project_id: 'launch', milestone_id: null },
          { id: 'docs', project_id: 'launch', milestone_id: null }
        ])
        expect(yield* sql`SELECT task_id, source_id, milestone FROM applied_task_milestones`).toEqual([
          { task_id: 'login', source_id: 'run-1', milestone: 'started' }
        ])
        expect(yield* sql`SELECT payload_json FROM task_history`).toEqual([
          { payload_json: { projectId: 'launch', milestoneId: 'alpha', previousProjectId: 'old' } }
        ])
        expect(yield* sql`SELECT action, entity_type, entity_id FROM audit_events`).toEqual([
          { action: 'project.created', entity_type: 'project', entity_id: 'launch' }
        ])
        expect(yield* sql`SELECT id, query_json FROM saved_views`).toEqual([
          {
            id: 'launch-work',
            query_json: {
              filter: {
                match: 'all',
                conditions: [
                  { field: 'project', op: 'in', value: ['launch', 'none'] },
                  { field: 'priority', op: 'in', value: ['high'] }
                ]
              },
              grouping: 'project',
              ordering: 'manual',
              layout: 'list',
              includeTriage: false
            }
          }
        ])
        expect(yield* sql`SELECT to_regclass('initiatives') AS initiatives`).toEqual([{ initiatives: null }])
      })
    )

    it.effect('keeps a Milestone and a Task tied to their Project through the renamed keys', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`DELETE FROM projects WHERE id = 'launch'`

        expect(yield* sql`SELECT count(*)::int AS milestones FROM milestones`).toEqual([{ milestones: 0 }])
        expect(yield* sql`SELECT project_id, milestone_id FROM tasks WHERE id = 'login'`).toEqual([
          { project_id: null, milestone_id: null }
        ])
      })
    )
  })
})
