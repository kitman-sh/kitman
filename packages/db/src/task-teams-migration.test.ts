import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261014120100_task_teams'

/** Today's shape: Workspaces with Project teams and teams without Projects, one with no team, and Tasks with keys. */
const seed = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient

  yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES
    ('acme', 'Acme', 'acme', now()), ('bravo', 'Bravo', 'bravo', now())`
  yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at) VALUES
    ('platform', 'Platform Team', 'acme', now() - interval '2 days', now()),
    ('engineering', 'Engineering', 'acme', now() - interval '1 day', now())`
  yield* sql`INSERT INTO projects (id, workspace_id, team_id, name, slug, source_type, default_status_mapping_json, created_at, updated_at)
    VALUES ('web', 'acme', 'platform', 'Web', 'web', 'manual', '{}', now(), now())`
  yield* sql`INSERT INTO tasks (id, workspace_id, project_id, title, work_source_kind, work_source_key, created_at, updated_at) VALUES
    ('words', 'acme', 'web', 'From words', 'words', NULL, now(), now()),
    ('linear-pt', 'acme', 'web', 'From Linear', 'tracker', 'PT-7', now(), now()),
    ('linear-eng', 'acme', 'web', 'From Linear too', 'tracker', 'eng-3', now(), now())`
})

const teamsOf = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient

  return yield* sql<{ readonly workspace: string; readonly name: string; readonly key: string }>`
    SELECT task_teams.workspace_id AS workspace, teams.name, task_teams.key
    FROM task_teams JOIN teams ON teams.id = task_teams.team_id
    ORDER BY task_teams.workspace_id, teams.name`
})

contract('Teams migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      'gives every team a Team with a unique key and the default workflow, a first Team to a Workspace without one, and reserves old key prefixes',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* seed
          yield* (yield* Migrations).apply(migration)

          expect(yield* teamsOf).toEqual([
            { workspace: 'acme', name: 'Engineering', key: 'ENG2' },
            { workspace: 'acme', name: 'Platform Team', key: 'PT2' },
            { workspace: 'bravo', name: 'Bravo', key: 'BRA' }
          ])

          expect(
            yield* sql<{ readonly workspace: string; readonly key: string; readonly status: string }>`
              SELECT workspace_id AS workspace, key, status FROM team_keys ORDER BY workspace_id, status, key`
          ).toEqual([
            { workspace: 'acme', key: 'ENG2', status: 'current' },
            { workspace: 'acme', key: 'PT2', status: 'current' },
            { workspace: 'acme', key: 'ACME', status: 'reserved' },
            { workspace: 'acme', key: 'ENG', status: 'reserved' },
            { workspace: 'acme', key: 'PT', status: 'reserved' },
            { workspace: 'bravo', key: 'BRA', status: 'current' }
          ])

          const workflows = yield* sql<{
            readonly team: string
            readonly states: string
            readonly defaultState: string
            readonly triage: boolean
            readonly mapping: string
          }>`
            SELECT task_teams.team_id AS team,
              string_agg(workflow_states.name || ':' || workflow_states.category, ',' ORDER BY workflow_states.position) AS states,
              (SELECT name FROM workflow_states WHERE id = task_teams.default_state_id) AS "defaultState",
              task_teams.triage_enabled AS triage,
              (SELECT string_agg(mapping.key || '>' || mapped.name, ',' ORDER BY mapping.key)
                FROM jsonb_each_text(task_teams.milestone_mapping) AS mapping
                JOIN workflow_states AS mapped ON mapped.id = mapping.value) AS mapping
            FROM task_teams JOIN workflow_states ON workflow_states.team_id = task_teams.team_id
            GROUP BY task_teams.team_id`

          expect(workflows).toHaveLength(3)

          for (const workflow of workflows)
            expect(workflow).toMatchObject({
              states:
                'Triage:triage,Backlog:backlog,Todo:unstarted,In Progress:started,In Review:started,Done:completed,Canceled:canceled,Duplicate:duplicate',
              defaultState: 'Backlog',
              triage: true,
              mapping: 'change_request_opened>In Review,merged>Done,started>In Progress'
            })
        })
    )
  })
})

const tasksMigration = '20261014120300_tasks_in_teams'

/** Tasks of each former Work Source kind with assorted statuses and clashing old keys, across two Project teams and a Project with none. */
const seedTasks = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient

  yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
  yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at) VALUES
    ('platform', 'Platform Team', 'acme', now() - interval '2 days', now()),
    ('engineering', 'Engineering', 'acme', now() - interval '1 day', now())`
  yield* sql`INSERT INTO projects (id, workspace_id, team_id, name, slug, source_type, default_status_mapping_json, created_at, updated_at) VALUES
    ('web', 'acme', 'platform', 'Web', 'web', 'manual', '{}', now(), now()),
    ('api', 'acme', 'engineering', 'API', 'api', 'manual', '{}', now(), now()),
    ('docs', 'acme', 'engineering', 'Docs', 'docs', 'manual', '{}', now(), now())`
  yield* sql`INSERT INTO tasks (id, workspace_id, project_id, title, status, work_source_kind, work_source_key, work_source_url, created_at, updated_at) VALUES
    ('words', 'acme', 'web', 'From words', 'open', 'words', 'acme-2', NULL, now() - interval '5 days', now()),
    ('linear-pt', 'acme', 'web', 'From Linear', 'In Progress', 'tracker', 'PT-7', 'https://linear.app/acme/issue/PT-7', now() - interval '4 days', now()),
    ('ticket', 'acme', 'web', 'From a plan', 'Won''t do', 'plan_ticket', 'acme-3', NULL, now() - interval '3 days', now()),
    ('linear-eng', 'acme', 'api', 'From Linear too', 'DONE', 'tracker', 'eng-3', NULL, now() - interval '2 days', now()),
    ('unteamed', 'acme', 'docs', 'In a Project with no team', 'review', 'words', 'ENG-3', NULL, now() - interval '1 day', now())`
})

contract('Tasks migration', () => {
  layer(databaseBefore(migration), { timeout: 120_000 })(it => {
    it.effect(
      'puts each Task in a Team with a key numbered in it, keeps its old keys resolving, and maps its state',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const migrations = yield* Migrations

          yield* seedTasks
          yield* migrations.apply(migration)
          yield* migrations.apply('20261014120200_open_projects_to_the_workspace')
          yield* sql`UPDATE projects SET team_id = NULL WHERE id = 'docs'`
          yield* migrations.apply(tasksMigration)

          expect(
            yield* sql<{
              readonly id: string
              readonly key: string
              readonly team: string
              readonly state: string
              readonly category: string
              readonly priority: number
              readonly creator: string
              readonly origin: unknown
            }>`
              SELECT tasks.id, tasks.task_key AS key, task_teams.key AS team, workflow_states.name AS state,
                tasks.state_category AS category, tasks.priority, tasks.creator_actor_type AS creator, tasks.origin_json AS origin
              FROM tasks
              JOIN task_teams ON task_teams.team_id = tasks.team_id
              JOIN workflow_states ON workflow_states.id = tasks.state_id
              ORDER BY tasks.created_at`
          ).toEqual([
            {
              id: 'words',
              key: 'PT2-1',
              team: 'PT2',
              state: 'Backlog',
              category: 'backlog',
              priority: 0,
              creator: 'system',
              origin: { kind: 'migrated', previousKeys: ['ACME-1', 'ACME-2'], formerSourceKind: 'words' }
            },
            {
              id: 'linear-pt',
              key: 'PT2-2',
              team: 'PT2',
              state: 'In Progress',
              category: 'started',
              priority: 0,
              creator: 'system',
              origin: {
                kind: 'migrated',
                previousKeys: ['ACME-2', 'PT-7'],
                formerSourceKind: 'tracker',
                formerSourceUrl: 'https://linear.app/acme/issue/PT-7'
              }
            },
            {
              id: 'ticket',
              key: 'PT2-3',
              team: 'PT2',
              state: 'Canceled',
              category: 'canceled',
              priority: 0,
              creator: 'system',
              origin: { kind: 'migrated', previousKeys: ['ACME-3'], formerSourceKind: 'plan_ticket' }
            },
            {
              id: 'linear-eng',
              key: 'ENG2-1',
              team: 'ENG2',
              state: 'Done',
              category: 'completed',
              priority: 0,
              creator: 'system',
              origin: { kind: 'migrated', previousKeys: ['ACME-4', 'ENG-3'], formerSourceKind: 'tracker' }
            },
            {
              id: 'unteamed',
              key: 'PT2-4',
              team: 'PT2',
              state: 'In Review',
              category: 'started',
              priority: 0,
              creator: 'system',
              origin: { kind: 'migrated', previousKeys: ['ACME-5', 'ENG-3'], formerSourceKind: 'words' }
            }
          ])

          expect(
            yield* sql<{ readonly key: string; readonly task: string; readonly current: boolean }>`
              SELECT key, task_id AS task, current FROM task_keys WHERE workspace_id = 'acme' ORDER BY key COLLATE "C"`
          ).toEqual([
            { key: 'ACME-1', task: 'words', current: false },
            { key: 'ACME-2', task: 'linear-pt', current: false },
            { key: 'ACME-3', task: 'ticket', current: false },
            { key: 'ACME-4', task: 'linear-eng', current: false },
            { key: 'ACME-5', task: 'unteamed', current: false },
            { key: 'ENG2-1', task: 'linear-eng', current: true },
            { key: 'PT-7', task: 'linear-pt', current: false },
            { key: 'PT2-1', task: 'words', current: true },
            { key: 'PT2-2', task: 'linear-pt', current: true },
            { key: 'PT2-3', task: 'ticket', current: true },
            { key: 'PT2-4', task: 'unteamed', current: true }
          ])

          expect(
            yield* sql<{ readonly key: string; readonly next: number }>`
              SELECT key, next_task_number AS next FROM task_teams WHERE workspace_id = 'acme' ORDER BY key`
          ).toEqual([
            { key: 'ENG2', next: 2 },
            { key: 'PT2', next: 5 }
          ])

          expect(
            yield* sql<{ readonly column: string }>`
              SELECT table_name || '.' || column_name AS column FROM information_schema.columns
              WHERE (table_name = 'tasks' AND column_name IN ('work_source_kind', 'work_source_connection_id', 'work_source_external_id', 'work_source_url', 'work_source_key', 'status', 'sync_state', 'last_synced_at'))
                OR (table_name = 'projects' AND column_name = 'team_id')`
          ).toEqual([])
          expect(
            yield* sql<{
              readonly counters: string | null
            }>`SELECT to_regclass('workspace_task_key_counters') AS counters`
          ).toEqual([{ counters: null }])
        })
    )
  })
})

const labelsMigration = '20261015002438_labels'

contract('Labels migration', () => {
  layer(databaseBefore(labelsMigration), { timeout: 120_000 })(it => {
    it.effect('turns each Task’s labels into Workspace Labels, one per name in any case, and links them', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES
          ('acme', 'Acme', 'acme', now()), ('bravo', 'Bravo', 'bravo', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at) VALUES
          ('eng', 'Engineering', 'acme', now(), now()), ('ops', 'Operations', 'bravo', now(), now())`
        yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id) VALUES
          ('eng', 'acme', 'ENG', 'eng-backlog'), ('ops', 'bravo', 'OPS', 'ops-backlog')`
        yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES
          ('eng-backlog', 'eng', 'Backlog', 'backlog', 0, '#95a2b3'), ('ops-backlog', 'ops', 'Backlog', 'backlog', 0, '#95a2b3')`
        yield* sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, state_id, state_category,
            creator_actor_type, creator_actor_id, origin_json, sort_key, labels_json, created_at, updated_at) VALUES
          ('first', 'acme', 'eng', 1, 'ENG-1', 'First', 'eng-backlog', 'backlog', 'system', 'kitman', '{"kind":"manual"}', '1', '["Bug", " ux ", "bug"]', now() - interval '2 days', now()),
          ('second', 'acme', 'eng', 2, 'ENG-2', 'Second', 'eng-backlog', 'backlog', 'system', 'kitman', '{"kind":"manual"}', '2', '["BUG", "Docs", ""]', now() - interval '1 day', now()),
          ('plain', 'acme', 'eng', 3, 'ENG-3', 'Plain', 'eng-backlog', 'backlog', 'system', 'kitman', '{"kind":"manual"}', '3', '[]', now(), now()),
          ('elsewhere', 'bravo', 'ops', 1, 'OPS-1', 'Elsewhere', 'ops-backlog', 'backlog', 'system', 'kitman', '{"kind":"manual"}', '1', '["bug"]', now(), now())`

        yield* (yield* Migrations).apply(labelsMigration)

        expect(
          yield* sql<{ readonly workspace: string; readonly name: string; readonly colored: boolean }>`
            SELECT workspace_id AS workspace, name, color ~ '^#[0-9a-f]{6}$' AS colored FROM labels ORDER BY workspace_id, name`
        ).toEqual([
          { workspace: 'acme', name: 'Bug', colored: true },
          { workspace: 'acme', name: 'Docs', colored: true },
          { workspace: 'acme', name: 'ux', colored: true },
          { workspace: 'bravo', name: 'bug', colored: true }
        ])
        expect(
          yield* sql<{ readonly task: string; readonly label: string }>`
            SELECT task_labels.task_id AS task, labels.name AS label
            FROM task_labels JOIN labels ON labels.id = task_labels.label_id
            ORDER BY task_labels.task_id, labels.name`
        ).toEqual([
          { task: 'elsewhere', label: 'bug' },
          { task: 'first', label: 'Bug' },
          { task: 'first', label: 'ux' },
          { task: 'second', label: 'Bug' },
          { task: 'second', label: 'Docs' }
        ])
        expect(
          yield* sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'tasks' AND column_name = 'labels_json'`
        ).toEqual([])
      })
    )
  })
})

const taskTypesMigration = '20261015023303_task_types'

contract('Task Types migration', () => {
  layer(databaseBefore(taskTypesMigration), { timeout: 120_000 })(it => {
    it.effect('gives every Workspace, existing and new, the six Task Types, and existing Tasks Feature', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES
          ('acme', 'Acme', 'acme', now()), ('bravo', 'Bravo', 'bravo', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at) VALUES
          ('eng', 'Engineering', 'acme', now(), now())`
        yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id) VALUES ('eng', 'acme', 'ENG', 'eng-backlog')`
        yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES
          ('eng-backlog', 'eng', 'Backlog', 'backlog', 0, '#95a2b3')`
        yield* sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, state_id, state_category,
            creator_actor_type, creator_actor_id, origin_json, sort_key, created_at, updated_at) VALUES
          ('first', 'acme', 'eng', 1, 'ENG-1', 'First', 'eng-backlog', 'backlog', 'system', 'kitman', '{"kind":"manual"}', '1', now(), now())`

        yield* (yield* Migrations).apply(taskTypesMigration)
        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('charlie', 'Charlie', 'charlie', now())`

        const types = yield* sql<{
          readonly workspace: string
          readonly types: string
        }>`
          SELECT workspace_id AS workspace,
            string_agg(name || ':' || outcome || ':' || default_loop || CASE WHEN is_default THEN ':default' ELSE '' END, ',' ORDER BY position) AS types
          FROM task_types GROUP BY workspace_id ORDER BY workspace_id`

        const six =
          'Feature:feature:build:default,Bug:bug:build,Refactor:refactor:build,Docs:docs:build,Migration:migration:build,Investigation:investigation:research'

        expect(types).toEqual([
          { workspace: 'acme', types: six },
          { workspace: 'bravo', types: six },
          { workspace: 'charlie', types: six }
        ])
        expect(
          yield* sql`SELECT tasks.id, task_types.name FROM tasks JOIN task_types ON task_types.id = tasks.type_id`
        ).toEqual([{ id: 'first', name: 'Feature' }])
      })
    )
  })
})

const milestonesMigration = '20261015032259_task_milestones'

contract('Task milestones migration', () => {
  layer(databaseBefore(milestonesMigration), { timeout: 120_000 })(it => {
    it.effect("maps every Team's completed milestone to In Review, else to where its ChangeRequest opens", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at) VALUES
          ('eng', 'Engineering', 'acme', now(), now()), ('ops', 'Operations', 'acme', now(), now()),
          ('sec', 'Security', 'acme', now(), now())`
        yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id, milestone_mapping) VALUES
          ('eng', 'acme', 'ENG', 'eng-review', '{"change_request_opened":"eng-review","merged":"eng-done"}'),
          ('ops', 'acme', 'OPS', 'ops-checking', '{"change_request_opened":"ops-checking"}'),
          ('sec', 'acme', 'SEC', 'sec-backlog', '{}')`
        yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES
          ('eng-review', 'eng', 'In Review', 'started', 0, '#22c55e'),
          ('eng-done', 'eng', 'Done', 'completed', 1, '#6366f1'),
          ('ops-checking', 'ops', 'Checking', 'started', 0, '#22c55e'),
          ('sec-backlog', 'sec', 'Backlog', 'backlog', 0, '#94a3b8'),
          ('sec-review', 'sec', 'In Review', 'started', 1, '#22c55e')`

        yield* (yield* Migrations).apply(milestonesMigration)

        expect(
          yield* sql`SELECT team_id AS team, milestone_mapping ->> 'completed' AS completed FROM task_teams ORDER BY team_id`
        ).toEqual([
          { team: 'eng', completed: 'eng-review' },
          { team: 'ops', completed: 'ops-checking' },
          { team: 'sec', completed: 'sec-review' }
        ])
      })
    )
  })
})

const readyForAgentsMigration = '20261015041850_ready_for_agents'

contract('Ready for agents migration', () => {
  layer(databaseBefore(readyForAgentsMigration), { timeout: 120_000 })(it => {
    it.effect(
      'gives every Team a Ready for agents state, marked for agent pickup, at the end of its unstarted states',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
          yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at) VALUES
          ('eng', 'Engineering', 'acme', now(), now()), ('ops', 'Operations', 'acme', now(), now())`
          yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id, milestone_mapping) VALUES
          ('eng', 'acme', 'ENG', 'eng-backlog', '{}'), ('ops', 'acme', 'OPS', 'ops-backlog', '{}')`
          yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES
          ('eng-backlog', 'eng', 'Backlog', 'backlog', 0, '#94a3b8'),
          ('eng-todo', 'eng', 'Todo', 'unstarted', 1, '#64748b'),
          ('eng-progress', 'eng', 'In Progress', 'started', 2, '#f59e0b'),
          ('eng-done', 'eng', 'Done', 'completed', 3, '#6366f1'),
          ('ops-backlog', 'ops', 'Backlog', 'backlog', 0, '#94a3b8'),
          ('ops-done', 'ops', 'Done', 'completed', 1, '#6366f1')`

          yield* (yield* Migrations).apply(readyForAgentsMigration)

          expect(
            yield* sql`SELECT team_id AS team, name, category, position, agent_pickup AS pickup FROM workflow_states ORDER BY team_id, position`
          ).toEqual([
            { team: 'eng', name: 'Backlog', category: 'backlog', position: 0, pickup: false },
            { team: 'eng', name: 'Todo', category: 'unstarted', position: 1, pickup: false },
            { team: 'eng', name: 'Ready for agents', category: 'unstarted', position: 2, pickup: true },
            { team: 'eng', name: 'In Progress', category: 'started', position: 3, pickup: false },
            { team: 'eng', name: 'Done', category: 'completed', position: 4, pickup: false },
            { team: 'ops', name: 'Backlog', category: 'backlog', position: 0, pickup: false },
            { team: 'ops', name: 'Ready for agents', category: 'unstarted', position: 1, pickup: true },
            { team: 'ops', name: 'Done', category: 'completed', position: 2, pickup: false }
          ])
        })
    )
  })
})

const blockedMigration = '20261114195142_blocked_workflow_state'

contract('Blocked state migration', () => {
  layer(databaseBefore(blockedMigration), { timeout: 120_000 })(it => {
    it.effect(
      'gives every Team a Blocked state at the end of its started states mapped to blocked, keeping a mapping it has',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
          yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at) VALUES
          ('eng', 'Engineering', 'acme', now(), now()), ('ops', 'Operations', 'acme', now(), now()),
          ('sec', 'Security', 'acme', now(), now())`
          yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id, milestone_mapping) VALUES
          ('eng', 'acme', 'ENG', 'eng-backlog', '{"merged":"eng-done"}'),
          ('ops', 'acme', 'OPS', 'ops-backlog', '{"blocked":"ops-stuck"}'),
          ('sec', 'acme', 'SEC', 'sec-backlog', '{}')`
          yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES
          ('eng-backlog', 'eng', 'Backlog', 'backlog', 0, '#94a3b8'),
          ('eng-progress', 'eng', 'In Progress', 'started', 1, '#f59e0b'),
          ('eng-review', 'eng', 'In Review', 'started', 2, '#22c55e'),
          ('eng-done', 'eng', 'Done', 'completed', 3, '#6366f1'),
          ('ops-backlog', 'ops', 'Backlog', 'backlog', 0, '#94a3b8'),
          ('ops-stuck', 'ops', 'Stuck', 'unstarted', 1, '#ef4444'),
          ('ops-done', 'ops', 'Done', 'completed', 2, '#6366f1'),
          ('sec-backlog', 'sec', 'Backlog', 'backlog', 0, '#94a3b8'),
          ('sec-blocked', 'sec', 'Blocked', 'backlog', 1, '#000000'),
          ('sec-done', 'sec', 'Done', 'completed', 2, '#6366f1')`

          yield* (yield* Migrations).apply(blockedMigration)

          expect(
            yield* sql`SELECT team_id AS team, name, category, position, agent_pickup AS pickup FROM workflow_states ORDER BY team_id, position`
          ).toEqual([
            { team: 'eng', name: 'Backlog', category: 'backlog', position: 0, pickup: false },
            { team: 'eng', name: 'In Progress', category: 'started', position: 1, pickup: false },
            { team: 'eng', name: 'In Review', category: 'started', position: 2, pickup: false },
            { team: 'eng', name: 'Blocked', category: 'started', position: 3, pickup: false },
            { team: 'eng', name: 'Done', category: 'completed', position: 4, pickup: false },
            { team: 'ops', name: 'Backlog', category: 'backlog', position: 0, pickup: false },
            { team: 'ops', name: 'Stuck', category: 'unstarted', position: 1, pickup: false },
            { team: 'ops', name: 'Blocked', category: 'started', position: 2, pickup: false },
            { team: 'ops', name: 'Done', category: 'completed', position: 3, pickup: false },
            { team: 'sec', name: 'Backlog', category: 'backlog', position: 0, pickup: false },
            { team: 'sec', name: 'Blocked', category: 'backlog', position: 1, pickup: false },
            { team: 'sec', name: 'Done', category: 'completed', position: 2, pickup: false }
          ])
          expect(
            yield* sql`SELECT task_teams.team_id AS team, task_teams.milestone_mapping AS mapping, mapped.name AS blocked
              FROM task_teams JOIN workflow_states AS mapped ON mapped.id = task_teams.milestone_mapping ->> 'blocked'
              ORDER BY task_teams.team_id`
          ).toEqual([
            { team: 'eng', mapping: { merged: 'eng-done', blocked: expect.any(String) }, blocked: 'Blocked' },
            { team: 'ops', mapping: { blocked: 'ops-stuck' }, blocked: 'Stuck' },
            { team: 'sec', mapping: { blocked: 'sec-blocked' }, blocked: 'Blocked' }
          ])
        })
    )
  })
})

const taskRelationsMigration = '20261015045950_task_relations'

contract('Task Relations migration', () => {
  layer(databaseBefore(taskRelationsMigration), { timeout: 120_000 })(it => {
    it.effect('makes every TaskDependency a blocks relation from its blocker, and drops task_dependencies', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, name, organization_id, created_at, updated_at) VALUES
          ('eng', 'Engineering', 'acme', now(), now())`
        yield* sql`INSERT INTO task_teams (team_id, workspace_id, key, default_state_id, milestone_mapping) VALUES
          ('eng', 'acme', 'ENG', 'eng-backlog', '{}')`
        yield* sql`INSERT INTO workflow_states (id, team_id, name, category, position, color) VALUES
          ('eng-backlog', 'eng', 'Backlog', 'backlog', 0, '#95a2b3')`
        yield* sql`INSERT INTO tasks (id, workspace_id, team_id, number, task_key, title, state_id, state_category,
            creator_actor_type, creator_actor_id, origin_json, sort_key, type_id, created_at, updated_at)
          SELECT id, 'acme', 'eng', number, 'ENG-' || number, id, 'eng-backlog', 'backlog', 'system', 'kitman', '{"kind":"manual"}',
            number::text, (SELECT id FROM task_types WHERE workspace_id = 'acme' AND is_default), now(), now()
          FROM (VALUES ('schema', 1), ('api', 2), ('web', 3)) AS seeded (id, number)`
        yield* sql`INSERT INTO task_dependencies (id, workspace_id, task_id, blocking_task_id, reason,
            created_by_actor_type, created_by_actor_id, created_at, updated_at) VALUES
          ('api-after-schema', 'acme', 'api', 'schema', 'plan_ticket', 'agent', 'run:1', now(), now()),
          ('web-after-api', 'acme', 'web', 'api', NULL, 'human', 'ada', now(), now())`

        yield* (yield* Migrations).apply(taskRelationsMigration)

        expect(
          yield* sql`SELECT id, kind, task_id AS task, related_task_id AS related, created_by_actor_id AS creator
            FROM task_relations ORDER BY id`
        ).toEqual([
          { id: 'api-after-schema', kind: 'blocks', task: 'schema', related: 'api', creator: 'run:1' },
          { id: 'web-after-api', kind: 'blocks', task: 'api', related: 'web', creator: 'ada' }
        ])
        expect(yield* sql`SELECT to_regclass('task_dependencies') AS dependencies`).toEqual([{ dependencies: null }])
      })
    )
  })
})
