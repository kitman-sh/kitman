import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore, Migrations } from './migration-test-support'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const migration = '20261224093630_resource_classes'

contract('Resource classes migration', () => {
  layer(databaseBefore(migration))(it => {
    it.effect('classes the work it finds, and turns the two old concurrency settings into the two pools', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES ('acme', 'Acme', 'acme', now())`
        yield* sql`INSERT INTO teams (id, organization_id, name, created_at) VALUES ('web', 'acme', 'Web', now())`
        yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch, created_at, updated_at)
          VALUES ('repo', 'acme', 'web', 'gitlab', 'gitlab.com', 'acme', 'web', 'main', now(), now())`
        yield* sql`INSERT INTO runs (id, workspace_id, team_id, loop_id, trigger_json, state_json, resource_version, claimable)
          VALUES ('run', 'acme', 'web', 'build', '{"event":"manual"}', '{}', 1, false)`

        yield* sql`INSERT INTO work_units (id, workspace_id, team_id, run_id, kind) VALUES
          ('step', 'acme', 'web', 'run', 'agent_step'),
          ('program', 'acme', 'web', 'run', 'orchestration'),
          ('checks', 'acme', 'web', 'run', 'verification'),
          ('alone', 'acme', 'web', 'run', 'verification'),
          ('resolve', 'acme', 'web', 'run', 'verification'),
          ('versions', 'acme', 'web', 'run', 'verification'),
          ('compare', 'acme', 'web', 'run', 'verification')`

        for (const [id, request, resolve, versions, compare] of [
          ['checks', { checks: ['test'] }, null, null, null],
          ['alone', { checks: ['test'], isolated: true }, null, null, null],
          ['resolve', null, { revisions: ['main'] }, null, null],
          ['versions', null, null, {}, null],
          ['compare', null, null, null, { base: 'a', head: 'b' }]
        ] as const)
          yield* sql`INSERT INTO run_verifications (id, workspace_id, team_id, run_id, repo_binding_id, step, deferred_name, revision, checks_json, request_json, resolve_json, versions_json, compare_json)
            VALUES (${id}, 'acme', 'web', 'run', 'repo', ${id}, ${`verify/${id}`}, 'head', '[]',
              ${request === null ? null : sql.json(request)}, ${resolve === null ? null : sql.json(resolve)},
              ${versions === null ? null : sql.json(versions)}, ${compare === null ? null : sql.json(compare)})`

        yield* sql`INSERT INTO agent_hosts (id, status, created_at, updated_at) VALUES ('host', 'active', now(), now())`

        for (const [id, settings] of [
          ['low', { concurrency: 2, verificationConcurrency: 3, priority: 'background' }],
          ['high', { concurrency: 20 }],
          ['auto', { verificationConcurrency: 'auto' }],
          ['unset', { sandbox: 'srt' }]
        ] as const) {
          yield* sql`INSERT INTO agents (id, name, host_id, mode, public_key, created_at, updated_at)
            VALUES (${id}, ${id}, 'host', 'autonomous', '{}', now(), now())`
          yield* sql`INSERT INTO runners (id, workspace_id, agent_identity_id, team_access_mode, name, capabilities_json, settings_json, applied_settings_json, created_at, updated_at)
            VALUES (${id}, 'acme', ${id}, 'all', ${id},
              ${sql.json({ harnesses: ['pi'], readsAutoSettings: true, resourceLimits: { maxConcurrentRuns: 2, maxRunSeconds: 60 } })},
              ${sql.json(settings)}, ${sql.json({ concurrency: 2, sandbox: 'srt' })}, now(), now())`
        }

        yield* sql`INSERT INTO runner_replicas (id, workspace_id, runner_id, name, capacity_json)
          VALUES ('replica', 'acme', 'low', 'replica', ${sql.json({ maxConcurrentRuns: 2, maxRunSeconds: 60 })})`

        yield* (yield* Migrations).apply(migration)

        expect(yield* sql`SELECT id, resource_class FROM work_units ORDER BY id`).toEqual([
          { id: 'alone', resource_class: 'exclusive' },
          { id: 'checks', resource_class: 'compute' },
          { id: 'compare', resource_class: 'io' },
          { id: 'program', resource_class: 'io' },
          { id: 'resolve', resource_class: 'io' },
          { id: 'step', resource_class: 'io' },
          { id: 'versions', resource_class: 'io' }
        ])
        expect(yield* sql`SELECT request_json FROM run_verifications WHERE id = 'alone'`).toEqual([
          { request_json: { checks: ['test'] } }
        ])
        expect(yield* sql`SELECT id, settings_json FROM runners ORDER BY id`).toEqual([
          { id: 'auto', settings_json: { computeConcurrency: 'auto' } },
          { id: 'high', settings_json: { ioConcurrency: 20 } },
          { id: 'low', settings_json: { ioConcurrency: 8, computeConcurrency: 3, priority: 'background' } },
          { id: 'unset', settings_json: { sandbox: 'srt' } }
        ])
        expect(yield* sql`SELECT capabilities_json, applied_settings_json FROM runners WHERE id = 'low'`).toEqual([
          {
            capabilities_json: { harnesses: ['pi'], resourceLimits: { maxRunSeconds: 60 } },
            applied_settings_json: { sandbox: 'srt' }
          }
        ])
        expect(yield* sql`SELECT capacity_json, claim_turn, compute_claim_turn FROM runner_replicas`).toEqual([
          { capacity_json: { maxRunSeconds: 60 }, claim_turn: 'overdue', compute_claim_turn: 'overdue' }
        ])
      })
    )
  })
})
