import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const carry = '20261029232007_carry_kits_to_installs'

const migration = '20261030180020_drop_old_kits'

const droppedTables = [
  'kits',
  'kit_sources',
  'kit_versions',
  'kit_installations',
  'kit_activations',
  'workspace_kit_assignments',
  'team_kits',
  'team_kit_policy_overrides',
  'workspace_policy_kit_backfills',
  'workspace_policy_kit_backfill_outcomes',
  'agent_sync_profiles'
]

contract('dropping the old Kit model', () => {
  layer(databaseBefore(carry), { timeout: 120_000 })(it => {
    it.effect(
      'drops its tables, keeps installs, and moves Memory, Decisions and Proposals about a Kit to its name',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient

          yield* sql`INSERT INTO users (id, name, email) VALUES ('ada', 'Ada', 'ada@example.test')`
          yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
          yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ('ada-acme', 'acme', 'ada', 'owner', now())`
          yield* sql`INSERT INTO teams (id, name, organization_id, created_at) VALUES ('platform', 'Platform', 'acme', now())`

          yield* sql`INSERT INTO kits (id, workspace_id, name, slug, content_markdown, created_at, updated_at) VALUES
          ('kit-engineering-acme-ponytail', 'acme', 'Ponytail', 'ponytail', 'Lazy.', now(), now()),
          ('kit-npm', 'acme', 'Acme Kit', 'acme-kit', 'Ours.', now(), now()),
          ('kit-authored', 'acme', 'House Style', 'house-style', 'Tabs.', now(), now())`

          yield* sql`INSERT INTO kit_sources (id, workspace_id, name, slug, summary, publisher_json, visibility, license_expression, source_type, provenance_json, created_at, updated_at) VALUES
          ('source-engineering-acme-ponytail', 'acme', 'Ponytail', 'engineering-ponytail', '', '{}', 'workspace', 'MIT', 'hosted', ${sql.json({ sourceType: 'hosted', path: 'engineering/ponytail' })}, now(), now()),
          ('source-npm', NULL, 'Acme Kit', 'acme-kit', '', '{}', 'public', 'MIT', 'package', ${sql.json({ sourceType: 'package', packageName: '@acme/kit', version: '1.0.0' })}, now(), now())`

          yield* sql`INSERT INTO kit_versions (id, kit_source_id, version, provenance_json, content_kit_id, created_at, updated_at) VALUES
          ('version-ponytail', 'source-engineering-acme-ponytail', '1', '{}', 'kit-engineering-acme-ponytail', now(), now()),
          ('version-npm', 'source-npm', '1', '{}', 'kit-npm', now(), now())`

          yield* sql`INSERT INTO kit_installations (id, kit_source_id, kit_version_id, scope_type, scope_id, pinned, enabled, installed_by_actor_type, installed_by_actor_id, created_at, updated_at) VALUES
          ('installation-ponytail', 'source-engineering-acme-ponytail', 'version-ponytail', 'workspace', 'acme', true, true, 'human', 'ada', now(), now()),
          ('installation-npm', 'source-npm', 'version-npm', 'team', 'platform', true, true, 'human', 'ada', now(), now())`

          yield* sql`INSERT INTO kit_activations (id, kit_installation_id, kit_source_id, kit_version_id, scope_type, scope_id, activation_type, created_at, updated_at)
          VALUES ('activation-ponytail', 'installation-ponytail', 'source-engineering-acme-ponytail', 'version-ponytail', 'workspace', 'acme', 'workspace_default', now(), now())`

          yield* sql`INSERT INTO workspace_kit_assignments (id, workspace_id, kit_id, created_at, updated_at)
          VALUES ('assignment-ponytail', 'acme', 'kit-engineering-acme-ponytail', now(), now())`
          yield* sql`INSERT INTO team_kits (id, workspace_id, team_id, kit_id, provenance, created_at) VALUES
          ('attached-authored', 'acme', 'platform', 'kit-authored', 'explicit', now())`
          yield* sql`INSERT INTO team_kit_policy_overrides (id, workspace_id, team_id, workspace_kit_assignment_id, created_by_actor_type, created_by_actor_id, created_at)
          VALUES ('opt-out', 'acme', 'platform', 'assignment-ponytail', 'human', 'ada', now())`
          yield* sql`INSERT INTO workspace_policy_kit_backfills (id, workspace_id, policy_revision, policy_snapshot_json, preview_token, created_by_actor_type, created_by_actor_id, created_at, updated_at)
          VALUES ('backfill', 'acme', 1, '{}', 'token', 'human', 'ada', now(), now())`
          yield* sql`INSERT INTO workspace_policy_kit_backfill_outcomes (id, workspace_id, backfill_id, team_id, team_name, preview_kind, created_at, updated_at)
          VALUES ('outcome', 'acme', 'backfill', 'platform', 'Platform', 'affected', now(), now())`
          yield* sql`INSERT INTO agent_sync_profiles (id, user_id, name, created_at, updated_at) VALUES ('profile', 'ada', 'laptop', now(), now())`
          yield* sql`INSERT INTO user_agent_preferences (user_id, default_harness, model_preferences_json, per_harness_kit_activations_json, agent_environment_json)
          VALUES ('ada', 'codex', ${sql.json([{ harness: 'codex', model: 'gpt-5' }])}, ${sql.json([{ harness: 'codex', kitId: 'kit-npm', enabled: true }])}, ${sql.json({ skills: [] })})`

          yield* sql`INSERT INTO memories (id, workspace_id, scope_type, scope_id, content, status, created_by_actor_type, created_by_actor_id, created_at, updated_at) VALUES
          ('memory-ponytail', 'acme', 'kit', 'kit-engineering-acme-ponytail', 'Delete first.', 'accepted', 'human', 'ada', now(), now()),
          ('memory-npm', 'acme', 'kit', 'kit-npm', 'Ours first.', 'accepted', 'human', 'ada', now(), now()),
          ('memory-authored', 'acme', 'kit', 'kit-authored', 'Tabs, always.', 'accepted', 'human', 'ada', now(), now()),
          ('memory-team', 'acme', 'team', 'platform', 'Ship daily.', 'accepted', 'human', 'ada', now(), now())`

          yield* sql`INSERT INTO decisions (id, workspace_id, scope_type, scope_id, title, decision, rationale, approved_by_actor_type, approved_by_actor_id, created_at, updated_at) VALUES
          ('decision-ponytail', 'acme', 'kit', 'kit-engineering-acme-ponytail', 'Lazy', 'Be lazy.', 'Less code.', 'human', 'ada', now(), now()),
          ('decision-authored', 'acme', 'kit', 'kit-authored', 'Tabs', 'Use tabs.', 'Taste.', 'human', 'ada', now(), now())`

          yield* sql`INSERT INTO proposals (id, workspace_id, team_id, target_type, target_id, title, summary, status, risk_level, approval_policy_json, proposed_by_actor_type, proposed_by_actor_id, created_at, updated_at) VALUES
          ('proposal-open', 'acme', 'platform', 'kit', 'kit-authored', 'Spaces', 'Use spaces.', 'in_review', 'low', ${sql.json({ mode: 'auto_approve_low_risk' })}, 'human', 'ada', now(), now()),
          ('proposal-applied', 'acme', 'platform', 'kit', 'kit-authored', 'Tabs', 'Use tabs.', 'applied', 'low', ${sql.json({ mode: 'auto_approve_low_risk' })}, 'human', 'ada', now(), now())`

          yield* sql`INSERT INTO packages (id, workspace_id, name, layer, created_at) VALUES ('house', 'acme', 'house', 'workspace', now())`
          yield* sql`INSERT INTO package_records (package_id, kind, key, record_id, deployed_json) VALUES
          ('house', 'kit', 'style', 'kit-authored', '{}'),
          ('house', 'schedule', 'nightly', 'schedule-1', '{}')`

          const migrations = yield* Migrations
          yield* migrations.apply(carry)

          const rows = (table: string) =>
            sql<{ readonly row: unknown }>`SELECT to_jsonb(t) AS row FROM ${sql(table)} t ORDER BY 1`.pipe(
              Effect.map(found => found.map(entry => entry.row))
            )

          const installs = yield* rows('packages')
          const appliedProposal = sql`SELECT to_jsonb(p) AS row FROM proposals p WHERE id = 'proposal-applied'`
          const appliedBefore = yield* appliedProposal

          expect(installs).not.toEqual([])

          yield* migrations.apply(migration)

          const remaining = yield* sql<{
            readonly name: string
          }>`SELECT table_name AS name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name IN ${sql.in(droppedTables)}`

          expect(remaining).toEqual([])
          expect(yield* rows('packages')).toEqual(installs)
          expect(yield* sql`SELECT kind, key FROM package_records`).toEqual([{ kind: 'schedule', key: 'nightly' }])

          const columns = yield* sql<{
            readonly name: string
          }>`SELECT column_name AS name FROM information_schema.columns
          WHERE table_name = 'user_agent_preferences' ORDER BY column_name`

          expect(columns.map(column => column.name)).not.toContain('per_harness_kit_activations_json')
          expect(columns.map(column => column.name)).not.toContain('agent_environment_json')
          expect(
            yield* sql`SELECT default_harness AS "defaultHarness", model_preferences_json AS "models" FROM user_agent_preferences`
          ).toEqual([{ defaultHarness: 'codex', models: [{ harness: 'codex', model: 'gpt-5' }] }])

          expect(
            yield* sql`SELECT id, scope_type AS "scopeType", scope_id AS "scopeId" FROM memories ORDER BY id`
          ).toEqual([
            { id: 'memory-authored', scopeType: 'kit', scopeId: 'house-style' },
            { id: 'memory-npm', scopeType: 'kit', scopeId: '@acme/kit' },
            { id: 'memory-ponytail', scopeType: 'kit', scopeId: '@kitman-sh/ponytail' },
            { id: 'memory-team', scopeType: 'team', scopeId: 'platform' }
          ])
          expect(
            yield* sql`SELECT id, scope_type AS "scopeType", scope_id AS "scopeId" FROM decisions ORDER BY id`
          ).toEqual([
            { id: 'decision-authored', scopeType: 'kit', scopeId: 'house-style' },
            { id: 'decision-ponytail', scopeType: 'kit', scopeId: '@kitman-sh/ponytail' }
          ])

          expect(yield* sql`SELECT status FROM proposals WHERE id = 'proposal-open'`).toEqual([{ status: 'canceled' }])
          expect(
            yield* sql`SELECT body, actor_type AS "actorType", actor_id AS "actorId" FROM proposal_comments WHERE proposal_id = 'proposal-open'`
          ).toEqual([
            {
              body: "Kits are no longer edited in Kitman; change the Kit's source",
              actorType: 'agent',
              actorId: 'kitman'
            }
          ])
          expect(yield* appliedProposal).toEqual(appliedBefore)
          expect(
            yield* sql`SELECT count(*)::int AS count FROM proposal_comments WHERE proposal_id = 'proposal-applied'`
          ).toEqual([{ count: 0 }])
        })
    )
  })
})
